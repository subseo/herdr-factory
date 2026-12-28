import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { checkTargets, isRange, targetFiles } from "../src/review-target.js";
import { FactoryError } from "../src/errors.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { commit, git, makeRepo } from "./helpers/git-repo.js";

/** A repo whose commit A changed src/a.js, src/old.js and ui/x.css; tracked src/b.js too. */
async function repoWithA() {
  const repo = await makeRepo("my repo", { "README.md": "hi\n", "src/b.js": "b\n" });
  commit(repo, { "src/a.js": "a\n", "src/old.js": "o\n", "ui/x.css": "x\n" }, "A");
  const A = git(repo, "rev-parse", "HEAD");
  return { repo, A, ctx: fakeCtx({ cwd: repo }) };
}

/** @param {Promise<unknown>} p @param {string} start */
async function refused(p, start) {
  await assert.rejects(p, (e) => {
    assert.ok(e instanceof FactoryError);
    assert.equal(e.code, 2);
    assert.ok(e.message.startsWith(start), e.message);
    return true;
  });
}

test("isRange: a target with .. is a range", () => {
  assert.equal(isRange("A^..A"), true);
  assert.equal(isRange("main...HEAD"), true);
  assert.equal(isRange("src/foo"), false);
});

test("checkTargets keeps ranges and paths as typed and stores a single commit as C^..C (AC1)", async () => {
  const { repo, A, ctx } = await repoWithA();
  assert.deepEqual(await checkTargets(ctx, repo, "main", [`${A}^..${A}`, "src", "src/*.js", `${A}~1...main`]),
    [`${A}^..${A}`, "src", "src/*.js", `${A}~1...main`]);
  assert.deepEqual(await checkTargets(ctx, repo, "main", [A]), [`${A}^..${A}`]);
  assert.deepEqual(await checkTargets(ctx, repo, "main", ["main"]), ["main^..main"]);
});

test("checkTargets: a path wins over a branch of the same name", async () => {
  const { repo, ctx } = await repoWithA();
  git(repo, "branch", "src");
  assert.deepEqual(await checkTargets(ctx, repo, "main", ["src"]), ["src"]);
});

test("checkTargets refuses a bad target with exit 2 and the target in front (AC1)", async () => {
  const { repo, A, ctx } = await repoWithA();
  await refused(checkTargets(ctx, repo, "main", ["nope..HEAD"]), 'review target "nope..HEAD": ');
  await refused(checkTargets(ctx, repo, "main", ["src", "docs/missing"]), 'review target "docs/missing": ');
  await refused(checkTargets(ctx, repo, "main", ["..HEAD"]), 'review target "..HEAD": ');
  await refused(checkTargets(ctx, repo, "main", [`${A}..`]), `review target "${A}..": `);
  await refused(checkTargets(ctx, repo, "main", ["HEAD..-x"]), 'review target "HEAD..-x": ');
});

test("checkTargets refuses a target that starts with - before any git call (AC1)", async () => {
  const repo = await makeRepo();
  const ctx = fakeCtx({ cwd: repo });
  await refused(checkTargets(ctx, repo, "main", ["-x"]), 'review target "-x": ');
  assert.deepEqual(ctx.calls, []);
});

test("targetFiles of a range: only files that still exist at the job's base (AC3)", async () => {
  const { repo, A } = await repoWithA();
  git(repo, "rm", "-q", "src/old.js");
  git(repo, "commit", "-q", "-m", "drop old");
  const wt = join(repo, "..", "job-wt");
  git(repo, "worktree", "add", "-q", "-b", "factory/001-audit", wt, "main");
  const ctx = fakeCtx({ cwd: wt });
  assert.deepEqual(await targetFiles(ctx, wt, "main", [`${A}^..${A}`]), ["src/a.js", "ui/x.css"]);
});

test("targetFiles: ranges and paths together, sorted, each file once (AC3)", async () => {
  const { repo, A, ctx } = await repoWithA();
  assert.deepEqual(await targetFiles(ctx, repo, "main", [`${A}^..${A}`, "src"]),
    ["src/a.js", "src/b.js", "src/old.js", "ui/x.css"]);
});

test("targetFiles refuses a target from board.json that starts with - before any git call", async () => {
  const repo = await makeRepo();
  const ctx = fakeCtx({ cwd: repo });
  await assert.rejects(targetFiles(ctx, repo, "main", ["--output=../x..y"]), (e) => {
    assert.ok(e instanceof FactoryError);
    assert.equal(e.code, 3);
    assert.ok(e.message.startsWith('review target "--output=../x..y": '), e.message);
    return true;
  });
  assert.deepEqual(ctx.calls, []);
});

test("targetFiles of a glob is what git ls-files lists for it (AC3)", async () => {
  const { repo, ctx } = await repoWithA();
  commit(repo, { "src/deep/c.js": "c\n", "src/d.ts": "d\n" });
  const listed = git(repo, "ls-files", "--", "src/*.js").split("\n").filter(Boolean).sort();
  assert.deepEqual(await targetFiles(ctx, repo, "main", ["src/*.js"]), listed);
  assert.ok(listed.includes("src/a.js") && !listed.includes("src/d.ts"));
});
