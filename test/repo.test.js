import { factoryError } from "./helpers/assert.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot, worktreeBase, jobPaths, taskPaths, changedFiles, dirtyFiles, currentBranch, headSha, irregularJobDir, jobFolderIds, jobDirs, workingChanges } from "../src/repo.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { makeRepo, git, commit, writeFiles } from "./helpers/git-repo.js";

test("repoRoot from inside a worktree is the main checkout (path with a space)", async () => {
  const repo = await makeRepo();
  const wt = join(repo, "..", "wt one");
  git(repo, "worktree", "add", "-q", "-b", "x", wt);
  const ctx = fakeCtx({ cwd: wt });
  assert.equal(await repoRoot(ctx), repo);
  assert.equal(await repoRoot(ctx, repo), repo);
});

test("repoRoot outside git fails with code 2", async () => {
  const ctx = fakeCtx({ cwd: mkdtempSync(join(tmpdir(), "fx-")) });
  await assert.rejects(repoRoot(ctx), factoryError(/not a git repository/, 2));
});

test("worktreeBase: herdr's setting or ~/.herdr/worktrees, plus the repo name", async () => {
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const ctx = fakeCtx({ cwd: home, home });
  assert.equal(await worktreeBase(ctx, "/x/sourdough"), join(home, ".herdr/worktrees/sourdough"));
  mkdirSync(join(home, ".config/herdr-app"), { recursive: true });
  writeFileSync(join(home, ".config/herdr-app/settings.json"), JSON.stringify({ worktrees: { directory: "~/wt" } }));
  assert.equal(await worktreeBase(ctx, "/x/sourdough"), join(home, "wt/sourdough"));
});

test("job and task paths", () => {
  assert.deepEqual(jobPaths("/r", "/w/r", "003-x"),
    { dir: "/r/factory/jobs/003-x", worktree: "/w/r/factory-003-x", branch: "factory/003-x" });
  assert.deepEqual(taskPaths("/w/r", "003-x", "t1-a"),
    { worktree: "/w/r/factory-003-x-t1-a", branch: "factory/003-x-t1-a" });
});

test("changedFiles, currentBranch, headSha", async () => {
  const repo = await makeRepo();
  const ctx = fakeCtx({ cwd: repo });
  git(repo, "switch", "-q", "-c", "feature");
  commit(repo, { "ui/a b.css": "x" });
  assert.deepEqual(await changedFiles(ctx, repo, "main"), ["ui/a b.css"]);
  assert.equal(await currentBranch(ctx, repo), "feature");
  assert.equal(await headSha(ctx, repo), git(repo, "rev-parse", "HEAD"));
});

test("dirtyFiles lists changes except the allowed ones", async () => {
  const repo = await makeRepo();
  const ctx = fakeCtx({ cwd: repo });
  assert.deepEqual(await dirtyFiles(ctx, repo), []);
  writeFiles(repo, { "factory/backlog.md": "- [ ] x", "README.md": "changed", "new file.txt": "n" });
  assert.deepEqual((await dirtyFiles(ctx, repo, ["factory/backlog.md"])).sort(), ["README.md", "new file.txt"]);
});

// 026 AC1: factory/jobs and JOB must be real folders.

/** REPO with JOB = factory/jobs/001-export (a real folder with design/), and OUT outside REPO. */
function jobFolders() {
  const repo = mkdtempSync(join(tmpdir(), "fx-repo-"));
  const jobs = join(repo, "factory/jobs");
  const job = join(jobs, "001-export");
  mkdirSync(join(job, "design"), { recursive: true });
  return { repo, jobs, job, out: mkdtempSync(join(tmpdir(), "fx-out-")) };
}

test("026 AC1 irregularJobDir: a real JOB in a real factory/jobs is fine", async () => {
  const f = jobFolders();
  assert.equal(await irregularJobDir(f.repo, "001-export"), null);
});

test("026 AC1 irregularJobDir: a linked JOB, a JOB file or a JOB FIFO is named", async () => {
  const link = jobFolders();
  renameSync(link.job, join(link.out, "job"));
  symlinkSync(join(link.out, "job"), link.job);
  assert.equal(await irregularJobDir(link.repo, "001-export"), "JOB");
  const file = jobFolders();
  rmSync(file.job, { recursive: true });
  writeFileSync(file.job, "x");
  assert.equal(await irregularJobDir(file.repo, "001-export"), "JOB");
  const fifo = jobFolders();
  rmSync(fifo.job, { recursive: true });
  execFileSync("mkfifo", [fifo.job]);
  assert.equal(await irregularJobDir(fifo.repo, "001-export"), "JOB");
});

test("026 AC1 irregularJobDir: a linked factory/jobs is named before JOB", async () => {
  const f = jobFolders();
  renameSync(f.jobs, join(f.out, "jobs"));
  symlinkSync(join(f.out, "jobs"), f.jobs);
  assert.ok(lstatSync(join(f.out, "jobs/001-export")).isDirectory());
  assert.equal(await irregularJobDir(f.repo, "001-export"), "factory/jobs");
});

test("026 AC1 irregularJobDir: a missing factory/jobs or JOB is fine", async () => {
  const f = jobFolders();
  assert.equal(await irregularJobDir(f.repo, "002-gone"), null);
  rmSync(f.jobs, { recursive: true });
  assert.equal(await irregularJobDir(f.repo, "001-export"), null);
});

test("026 AC1 irregularJobDir: a linked JOB/design is not its business", async () => {
  const f = jobFolders();
  rmSync(join(f.job, "design"), { recursive: true });
  symlinkSync(f.out, join(f.job, "design"));
  assert.equal(await irregularJobDir(f.repo, "001-export"), null);
});

test("jobFolderIds changes when factory/jobs, JOB or JOB/design is swapped, even for a link to a copy", async () => {
  for (const which of ["jobs", "job", "design"]) {
    const f = jobFolders();
    const before = await jobFolderIds(f.repo, "001-export");
    assert.equal(await jobFolderIds(f.repo, "001-export"), before);
    const path = which === "jobs" ? f.jobs : which === "job" ? f.job : join(f.job, "design");
    renameSync(path, join(f.out, "moved"));
    execFileSync("cp", ["-r", join(f.out, "moved"), join(f.out, "copy")]);
    symlinkSync(join(f.out, "copy"), path);
    assert.notEqual(await jobFolderIds(f.repo, "001-export"), before, which);
  }
});

test("jobDirs: REPO and the job's worktrees git lists for this repo, not the computed path", async () => {
  const repo = await makeRepo("app");
  const base = mkdtempSync(join(tmpdir(), "fx-wt-"));
  const ctx = fakeCtx({ cwd: repo });
  // Another repo also called app took the computed path; this repo's job worktree is elsewhere.
  mkdirSync(join(base, "factory-001-x"));
  const own = join(mkdtempSync(join(tmpdir(), "fx-own-")), "job");
  git(repo, "worktree", "add", "-q", "-b", "factory/001-x", own);
  git(repo, "worktree", "add", "-q", "-b", "factory/001-x-t1-a", join(base, "factory-001-x-t1-a"));
  git(repo, "worktree", "add", "-q", "-b", "factory/002-y", join(base, "factory-002-y"));
  const dirs = await jobDirs(ctx, repo, base, "001-x");
  assert.deepEqual(dirs, [repo, own, join(base, "factory-001-x-t1-a")]);
});

test("jobDirs: below a symlinked worktree base both the named and the real path count", async () => {
  const repo = await makeRepo("app");
  const real = mkdtempSync(join(tmpdir(), "fx-real-"));
  const link = join(mkdtempSync(join(tmpdir(), "fx-link-")), "wt");
  symlinkSync(real, link);
  git(repo, "worktree", "add", "-q", "-b", "factory/001-x", join(link, "factory-001-x"));
  const dirs = await jobDirs(fakeCtx({ cwd: repo }), repo, link, "001-x");
  assert.ok(dirs.includes(join(real, "factory-001-x")), dirs.join("\n"));
  assert.ok(dirs.includes(join(link, "factory-001-x")), dirs.join("\n"));
});

test("AC5 a moved file counts with both names: committed, staged and in the working tree", async () => {
  const repo = await makeRepo("my repo", { "src/auth.ts": "a\nb\nc\n", "src/b.ts": "d\ne\nf\n" });
  const ctx = fakeCtx({ cwd: repo });
  git(repo, "switch", "-q", "-c", "feature");
  mkdirSync(join(repo, "ui"));
  git(repo, "mv", "src/auth.ts", "ui/auth.ts");
  git(repo, "commit", "-qm", "move");
  assert.deepEqual(await changedFiles(ctx, repo, "main"), ["src/auth.ts", "ui/auth.ts"]);
  git(repo, "mv", "src/b.ts", "ui/b.ts");
  assert.deepEqual(await workingChanges(ctx, repo, "main"), ["src/auth.ts", "src/b.ts", "ui/auth.ts", "ui/b.ts"]);
});
