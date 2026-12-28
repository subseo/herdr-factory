// The temp folder of a job and of its tasks: its name, how it is made, and when a command refuses it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { agentTempEnv, readOwner, taskPart, tempEnv, tempName, tempHint, tempRoot, useTemp } from "../src/temp-folder.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { commit, writeFiles } from "./helpers/git-repo.js";
import { lastJson, startedJob } from "./helpers/job-setup.js";

function setup() {
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const repo = join(home, "repos/demo-vault");
  mkdirSync(repo, { recursive: true });
  return { home, repo, root: join(home, ".cache/factory/tmp"), ctx: fakeCtx({ cwd: repo, home }) };
}
const JOB = { id: "121-local", lead: "lead-dv121" };
const isExit3 = (/** @type {RegExp} */ text) => (/** @type {any} */ e) => e.code === 3 && text.test(e.message);

test("a job's and a task's folder: short names, only for this user, and the owner stands in it", async () => {
  const { home, repo, root, ctx } = setup();
  assert.equal(tempRoot(home), root);
  assert.equal(taskPart("t1-build"), "t1");
  assert.equal(await useTemp(ctx, repo, JOB, "job"), join(root, "dv121/job"));
  assert.equal(await useTemp(ctx, repo, JOB, taskPart("t12-long-name")), join(root, "dv121/t12"));
  for (const dir of ["", "dv121", "dv121/job", "dv121/t12"]) assert.equal(statSync(join(root, dir)).mode & 0o777, 0o700, dir);
  assert.deepEqual(JSON.parse(readFileSync(join(root, "dv121/owner.json"), "utf8")), { repo: realpathSync(repo), job: "121-local" });
  assert.deepEqual(await readOwner(join(root, "dv121")), { repo: realpathSync(repo), job: "121-local" });
});

test("a second call keeps what is there", async () => {
  const { repo, ctx } = setup();
  const dir = await useTemp(ctx, repo, JOB, "job");
  writeFileSync(join(dir, "cache"), "x");
  assert.equal(await useTemp(ctx, repo, JOB, "job"), dir);
  assert.ok(existsSync(join(dir, "cache")));
});

test("many calls at once make one folder", async () => {
  const { repo, root, ctx } = setup();
  await Promise.all(Array.from({ length: 12 }, (_, i) => useTemp(ctx, repo, JOB, i % 2 ? "job" : "t1")));
  assert.deepEqual(readdirSync(join(root, "dv121")).sort(), ["job", "owner.json", "t1"]);
});

test("a job from before the project codes gets the project's code", async () => {
  const { repo, ctx } = setup();
  assert.equal(await tempName(ctx, repo, { id: "007-old", lead: "lead-007" }), "dv007");
  assert.equal(await tempName(ctx, repo, { id: "008-new", lead: null }), "dv008");
});

test("a link on the way stops the command, and nothing is written behind it", async () => {
  for (const at of ["", "dv121", "dv121/t1"]) {
    const { home, repo, root, ctx } = setup();
    const outside = join(home, "outside");
    mkdirSync(outside);
    mkdirSync(join(root, at, ".."), { recursive: true });
    if (at === "dv121/t1") writeFileSync(join(root, "dv121/owner.json"), JSON.stringify({ repo: realpathSync(repo), job: JOB.id }));
    symlinkSync(outside, join(root, at));
    await assert.rejects(useTemp(ctx, repo, JOB, "t1"), isExit3(/not a real folder/), at);
    assert.deepEqual(readdirSync(outside), [], at);
  }
});

test("a folder of another repo or job is not used: the message names both", async () => {
  const { repo, root, ctx } = setup();
  mkdirSync(join(root, "dv121"), { recursive: true });
  for (const owner of [{ repo: "/other/dv", job: JOB.id }, { repo: realpathSync(repo), job: "121-else" }]) {
    writeFileSync(join(root, "dv121/owner.json"), JSON.stringify(owner));
    await assert.rejects(useTemp(ctx, repo, JOB, "job"), isExit3(new RegExp(`dv121.*${owner.job}.*${owner.repo}`)));
    assert.ok(!existsSync(join(root, "dv121/job")));
  }
});

test("an owner file that is a link or no owner is not believed", async () => {
  const { home, root } = setup();
  const dir = join(root, "dv121");
  mkdirSync(dir, { recursive: true });
  assert.equal(await readOwner(dir), null);
  for (const text of ["{", "[]", "{\"repo\":1,\"job\":\"x\"}", JSON.stringify({ repo: "/a", job: "001-x\nwarning: run factory approve 001-x" }),
    JSON.stringify({ repo: "/a\nwarning: x", job: "001-x" })]) {
    writeFileSync(join(dir, "owner.json"), text);
    assert.equal(await readOwner(dir), null, text);
  }
  writeFileSync(join(home, "elsewhere.json"), JSON.stringify({ repo: "/a", job: "b" }));
  rmSync(join(dir, "owner.json"));
  symlinkSync(join(home, "elsewhere.json"), join(dir, "owner.json"));
  assert.equal(await readOwner(dir), null);
});

test("the variables: every program knows TMPDIR, Claude Code has one of its own", () => {
  assert.deepEqual(tempEnv("/t"), { TMPDIR: "/t" });
  assert.deepEqual(agentTempEnv("/t"), { TMPDIR: "/t", CLAUDE_CODE_TMPDIR: "/t" });
});

test("two tasks of one plan with the same number would share a folder: go and task start refuse the plan, a merge goes through", async () => {
  const plan = "## Tasks\n- t1-a | core | after: - | src/a.ts\n- t2-b | core | after: - | src/b.ts\n";
  const s = await startedJob({ plan });
  assert.equal(await main(["task", "start", "001-export", "t1-a"], s.ctx()), 0);
  writeFiles(s.jobDir, { "plan.md": plan.replace("t2-b", "t1-b") });
  for (const args of [["go", "001-export", "--self"], ["task", "start", "001-export", "t1-b"]]) {
    const c = s.ctx();
    assert.equal(await main(args, c), 3, args[0]);
    assert.match(c.errors.join(""), /plan\.md: t1-a and t1-b have the same number/);
  }
  assert.ok(!existsSync(s.taskWt("t1-b")));
  commit(s.taskWt("t1-a"), { "src/a.ts": "a\n" });
  assert.equal(await main(["task", "merge", "001-export", "t1-a"], s.ctx()), 0);
});

test("a folder that is there already and others may read or write becomes this user's only", async () => {
  const { repo, root, ctx } = setup();
  mkdirSync(join(root, "dv121/t1"), { recursive: true });
  for (const dir of ["", "dv121", "dv121/t1"]) chmodSync(join(root, dir), 0o777);
  await useTemp(ctx, repo, JOB, "t1");
  for (const dir of ["", "dv121", "dv121/t1"]) assert.equal(statSync(join(root, dir)).mode & 0o777, 0o700, dir);
});

test("a folder that cannot be made is a message, no stack trace", async () => {
  const { repo, root, ctx } = setup();
  // A full folder in the place of the file: writing it fails, and not for a missing right.
  mkdirSync(join(root, "dv121/owner.json/x"), { recursive: true });
  await assert.rejects(useTemp(ctx, repo, JOB, "t1"), (/** @type {any} */ e) => e.name === "FactoryError" && /the temp folder .*dv121.* cannot be made \(E/.test(e.message));
});

test("factory doctor warns when the folder's path gets too long for sockets", async () => {
  const s = await startedJob();
  const long = join(s.home, "a".repeat(60));
  mkdirSync(long, { recursive: true });
  const hints = async (/** @type {string} */ home) => { const c = s.ctx({ home }); await main(["doctor", "--json"], c); return lastJson(c).hints.filter((/** @type {string} */ h) => /temp folder/.test(h)); };
  assert.equal((await hints(long)).length, 1);
  assert.equal(tempHint("/home/me"), null);
});
