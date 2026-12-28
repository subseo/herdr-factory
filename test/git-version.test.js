import { test } from "node:test";
import assert from "node:assert/strict";
import { gitVersionProblem, MIN_GIT, parseGitVersion, requireGitVersion } from "../src/git-version.js";
import { makeRepo } from "./helpers/git-repo.js";
import { fakeCtx } from "./helpers/fake-ctx.js";

const FIX = "install a newer git (Ubuntu 24.04 ships 2.43: add ppa:git-core/ppa)";
const NEEDS = "the factory needs git 2.46 or newer to block git push in its worktrees";

test("AC1 parses git version 2.43.0", () => {
  assert.deepEqual(parseGitVersion("git version 2.43.0"), [2, 43, 0]);
  assert.deepEqual(parseGitVersion("git version 2.43.0\n"), [2, 43, 0]);
});

test("AC1 parses vendor suffixes, release candidates and two-part versions", () => {
  assert.deepEqual(parseGitVersion("git version 2.39.3 (Apple Git-146)"), [2, 39, 3]);
  assert.deepEqual(parseGitVersion("git version 2.45.1.windows.1"), [2, 45, 1]);
  assert.deepEqual(parseGitVersion("git version 2.46.0.rc0"), [2, 46, 0]);
  assert.deepEqual(parseGitVersion("git version 2.46"), [2, 46, 0]);
});

test("AC1 no version gives null", () => {
  assert.equal(parseGitVersion(""), null);
  assert.equal(parseGitVersion("hello"), null);
  assert.equal(parseGitVersion("git version unknown"), null);
});

test("AC2 the minimum is 2.46: 2.46.0, 2.56.0 and 3.0.0 have no problem", () => {
  assert.equal(MIN_GIT, "2.46");
  for (const v of ["2.46.0", "2.56.0", "3.0.0", "2.46.0.rc0"]) assert.equal(gitVersionProblem(`git version ${v}\n`), null, v);
});

test("AC2 too old: the exact text names the found version and the fix", () => {
  assert.equal(gitVersionProblem("git version 2.45.2"), `git 2.45.2 is too old: ${NEEDS}; ${FIX}`);
  assert.equal(gitVersionProblem("git version 2.46"), null);
  assert.equal(gitVersionProblem("git version 1.99.9"), `git 1.99.9 is too old: ${NEEDS}; ${FIX}`);
  assert.equal(gitVersionProblem("git version 2.9"), `git 2.9.0 is too old: ${NEEDS}; ${FIX}`);
});

test("AC2 unreadable: the first output line, trimmed, is quoted", () => {
  assert.equal(gitVersionProblem("hello"), `could not read the git version from git --version ("hello"): ${NEEDS}; ${FIX}`);
  assert.equal(gitVersionProblem("  hello  \nsecond line\n"), `could not read the git version from git --version ("hello"): ${NEEDS}; ${FIX}`);
  assert.equal(gitVersionProblem(""), `could not read the git version from git --version (""): ${NEEDS}; ${FIX}`);
});

test("requireGitVersion: ok on a new git, exit 3 with the problem on an old or unreadable one", async () => {
  const repo = await makeRepo();
  await requireGitVersion(fakeCtx({ cwd: repo, gitVersion: "git version 2.46.0" }));
  await assert.rejects(requireGitVersion(fakeCtx({ cwd: repo, gitVersion: "git version 2.43.0" })),
    (/** @type {any} */ e) => e.code === 3 && e.message === `git 2.43.0 is too old: ${NEEDS}; ${FIX}`);
  await assert.rejects(requireGitVersion(fakeCtx({ cwd: repo, gitVersion: "hello" })),
    (/** @type {any} */ e) => e.code === 3 && e.message.startsWith('could not read the git version from git --version ("hello")'));
});

test("requireGitVersion: a failed git --version counts as unreadable", async () => {
  const repo = await makeRepo();
  const ctx = fakeCtx({ cwd: repo });
  const failing = { ...ctx, run: async () => ({ code: 127, stdout: "", stderr: "not found" }) };
  await assert.rejects(requireGitVersion(failing),
    (/** @type {any} */ e) => e.code === 3 && e.message.startsWith('could not read the git version from git --version ("")'));
});

test("the real git passes (the factory's own minimum)", async () => {
  const repo = await makeRepo();
  await requireGitVersion(fakeCtx({ cwd: repo }));
});

test("fakeCtx gitVersion answers git --version and records the call; other git calls stay real", async () => {
  const repo = await makeRepo();
  const ctx = fakeCtx({ cwd: repo, gitVersion: "git version 2.43.0" });
  assert.deepEqual(await ctx.run("git", ["--version"]), { code: 0, stdout: "git version 2.43.0\n", stderr: "" });
  assert.deepEqual(ctx.calls.at(-1), { cmd: "git", args: ["--version"], cwd: undefined });
  assert.equal((await ctx.run("git", ["rev-parse", "--is-inside-work-tree"], { cwd: repo })).stdout.trim(), "true");
});
