import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { guardBlocker, guardPushes, pushGuardGaps, PUSH_GUARD_URL } from "../src/push-guard.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { hcRunOutput } from "./helpers/fixtures.js";
import { addBareRemote, branches, git, makeRepo, writeFiles } from "./helpers/git-repo.js";
import { CONFIG, patchJob } from "./helpers/job-setup.js";

/** @typedef {{cmd: string, args: string[]}} Call */

const pushUrls = (/** @type {string} */ dir, /** @type {string} */ remote) => git(dir, "remote", "get-url", "--push", "--all", remote);
const gitDir = (/** @type {string} */ dir) => git(dir, "rev-parse", "--path-format=absolute", "--git-dir");
const configWorktree = (/** @type {string} */ wt) => join(gitDir(wt), "config.worktree");
const read = (/** @type {string} */ path) => readFileSync(path, "utf8");
/** @param {string} cwd @param {string} cmd @param {string[]} args */
const attempt = (cwd, cmd, args) => spawnSync(cmd, args, { cwd, encoding: "utf8" });

/** A repo with a bare `origin` and a linked worktree on a factory branch. @param {{pushurl?: boolean, gitVersion?: string}} [opts] */
async function linked({ pushurl = false, gitVersion } = {}) {
  const repo = await makeRepo();
  const bare = addBareRemote(repo);
  if (pushurl) git(repo, "config", "remote.origin.pushurl", bare);
  const wt = join(mkdtempSync(join(tmpdir(), "fx-wt-")), "factory-001-x");
  git(repo, "worktree", "add", "-q", "-b", "factory/001-x", wt);
  return { repo, bare, wt, ctx: fakeCtx({ cwd: repo, gitVersion }) };
}

/** A repo with project.json and a bare `origin`, job 001-export queued (not started).
 *  `gitVersion` fakes `git --version` for the ctx() calls after `job new`.
 *  @param {{pushurl?: boolean, remote?: boolean, plan?: string, gitVersion?: string}} [opts] */
async function queuedJob({ pushurl = false, remote = true, plan = "## Tasks\n- t2-api | core | after: - | src/api/*\n", gitVersion } = {}) {
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify(CONFIG), "src/types.ts": "a\n" });
  const bare = remote ? addBareRemote(repo) : "";
  if (pushurl) git(repo, "config", "remote.origin.pushurl", bare);
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  /** @param {string} [version] */
  const make = (version) => fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" }, gitVersion: version,
    responses: { hc: { run: (args) => ({ code: 0, stdout: hcRunOutput(args[args.indexOf("--name") + 1]), stderr: "" }),
      ls: { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" } } } });
  await main(["job", "new", "export"], make());
  const ctx = () => make(gitVersion);
  const wt = join(home, ".herdr/worktrees/my repo");
  const jobDir = join(repo, "factory/jobs/001-export");
  /** Writes the plan once the job runs (job start makes the job folder). */
  /** The job's plan, and its factory go. */
  const writePlan = () => { writeFiles(jobDir, { "plan.md": plan }); patchJob({ repo }, (j) => { j.stage = "plan"; }); };
  const board = () => JSON.parse(read(join(repo, "factory/board.json")));
  return { repo, bare, home, ctx, jobDir, writePlan, board, jobWt: join(wt, "factory-001-export"),
    taskWt: (/** @type {string} */ t) => join(wt, `factory-001-export-${t}`) };
}

/** Index of the hc run call and of the last `git config --worktree` call. @param {Call[]} calls */
function order(calls) {
  const run = calls.findIndex((c) => c.cmd === "hc" && c.args[0] === "run");
  const guard = calls.findLastIndex((c) => c.cmd === "git" && c.args[0] === "config" && c.args.includes("--worktree"));
  return { run, guard };
}
const hcRuns = (/** @type {Call[]} */ calls) => calls.filter((c) => c.cmd === "hc" && c.args[0] === "run").length;

test("AC1 job start guards the job worktree before the lead starts", async () => {
  const j = await queuedJob();
  const c = j.ctx();
  assert.equal(await main(["job", "start", "001-export"], c), 0);
  assert.equal(pushUrls(j.jobWt, "origin"), PUSH_GUARD_URL);
  const { run, guard } = order(c.calls);
  assert.ok(guard >= 0 && run > guard, `guard ${guard} before hc run ${run}`);
});

test("AC1 every push form from the job worktree fails inside git", async () => {
  const j = await queuedJob();
  await main(["job", "start", "001-export"], j.ctx());
  const forms = [
    attempt(j.jobWt, "git", ["push", "origin", "HEAD:x"]),
    attempt(tmpdir(), "git", ["-C", j.jobWt, "push", "origin", "HEAD:x"]),
    attempt(tmpdir(), "sh", ["-c", `cd '${j.jobWt}' && git push origin HEAD:x`]),
  ];
  for (const r of forms) {
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /factory-no-push/);
  }
  assert.ok(!branches(j.bare).includes("x"));
});

test("AC2 the main checkout keeps its push URL and config, and still pushes", async () => {
  const j = await queuedJob({ pushurl: true });
  const urls = pushUrls(j.repo, "origin");
  const config = join(j.repo, ".git/config");
  const before = read(config);
  assert.equal(await main(["job", "start", "001-export"], j.ctx()), 0);
  assert.equal(pushUrls(j.repo, "origin"), urls);
  const after = read(config);
  assert.match(after, /\[extensions\]\n\tworktreeConfig = true\n/);
  assert.equal(after.replace(/\[extensions\]\n\tworktreeConfig = true\n/, ""), before);
  assert.ok(!existsSync(join(j.repo, ".git/config.worktree")));
  const r = attempt(j.repo, "git", ["push", "origin", "HEAD:from-main"]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(branches(j.bare).includes("from-main"));
});

test("AC3 a shared push URL is reset in the worktree: only the guard URL is used", async () => {
  const l = await linked({ pushurl: true });
  assert.deepEqual(await guardPushes(l.ctx, l.wt), ["origin"]);
  assert.equal(pushUrls(l.wt, "origin"), PUSH_GUARD_URL);
  const r = attempt(l.wt, "git", ["push", "origin", "HEAD:y"]);
  assert.notEqual(r.status, 0);
  assert.ok(!branches(l.bare).includes("y"));
  assert.equal(git(l.repo, "config", "--local", "remote.origin.pushurl"), l.bare);
});

test("AC3 a remote without any push URL gets one pushurl line, no empty reset", async () => {
  const l = await linked();
  addBareRemote(l.repo, "upstream");
  assert.deepEqual((await guardPushes(l.ctx, l.wt)).sort(), ["origin", "upstream"]);
  assert.equal(git(l.wt, "config", "--file", configWorktree(l.wt), "--get-all", "remote.upstream.pushurl"), PUSH_GUARD_URL);
  assert.equal(pushUrls(l.wt, "upstream"), PUSH_GUARD_URL);
});

test("AC4 a task worktree is guarded for every remote, also one added after the job start, before the developer", async () => {
  const j = await queuedJob();
  await main(["job", "start", "001-export"], j.ctx());
  j.writePlan();
  addBareRemote(j.repo, "upstream");
  const c = j.ctx();
  assert.equal(await main(["task", "start", "001-export", "t2-api"], c), 0);
  const wt = j.taskWt("t2-api");
  assert.equal(pushUrls(wt, "origin"), PUSH_GUARD_URL);
  assert.equal(pushUrls(wt, "upstream"), PUSH_GUARD_URL);
  const { run, guard } = order(c.calls);
  assert.ok(guard >= 0 && run > guard, `guard ${guard} before hc run ${run}`);
});

test("AC4 a resume guards a remote added since the first start", async () => {
  const j = await queuedJob();
  await main(["job", "start", "001-export"], j.ctx());
  addBareRemote(j.repo, "upstream");
  const c = j.ctx();
  assert.equal(await main(["job", "start", "001-export", "--json"], c), 0);
  assert.equal(JSON.parse(c.output.at(-1) ?? "{}").resumed, true);
  assert.equal(pushUrls(j.jobWt, "upstream"), PUSH_GUARD_URL);
  const { run, guard } = order(c.calls);
  assert.ok(guard >= 0 && run > guard);
});

test("AC5 a small job's task start guards the job worktree before the developer", async () => {
  const j = await queuedJob({ plan: "## Tasks\n- t1-fix | core | after: - | src/types.ts\n" });
  await main(["job", "start", "001-export"], j.ctx());
  j.writePlan();
  writeFiles(j.jobDir, { "status/lead.json": JSON.stringify({ size: "S", type: "bugfix" }) });
  addBareRemote(j.repo, "upstream");
  const c = j.ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-fix"], c), 0);
  assert.equal(pushUrls(j.jobWt, "upstream"), PUSH_GUARD_URL);
  const { run, guard } = order(c.calls);
  assert.ok(guard >= 0 && run > guard, `guard ${guard} before hc run ${run}`);
});

test("AC6 a repo without remotes is not changed by job start and task start", async () => {
  const j = await queuedJob({ remote: false });
  const config = join(j.repo, ".git/config");
  const before = read(config);
  assert.equal(await main(["job", "start", "001-export"], j.ctx()), 0);
  j.writePlan();
  assert.equal(await main(["task", "start", "001-export", "t2-api"], j.ctx()), 0);
  assert.equal(read(config), before);
  assert.doesNotMatch(read(config), /extensions/);
  assert.ok(!existsSync(configWorktree(j.taskWt("t2-api"))));
});

test("AC7 core.worktree in the shared config: job start exits 3 before the lead, the job is queued again", async () => {
  const j = await queuedJob();
  git(j.repo, "config", "core.worktree", j.repo);
  const config = join(j.repo, ".git/config");
  const before = read(config);
  const c = j.ctx();
  assert.equal(await main(["job", "start", "001-export", "--json"], c), 3);
  const msg = JSON.parse(c.output.at(-1) ?? "{}").error ?? c.errors.join("\n") + c.output.join("\n");
  assert.match(msg, /core\.worktree/);
  assert.match(msg, /\.git\/config\.worktree/);
  assert.equal(hcRuns(c.calls), 0);
  assert.equal(j.board().jobs[0].stage, "queued");
  assert.deepEqual(j.board().queue, ["001-export"]);
  assert.equal(read(config), before);
  // A half-made worktree would be skipped by seed next time and show unguarded in doctor.
  assert.ok(!existsSync(j.jobWt));
  assert.doesNotMatch(git(j.repo, "worktree", "list"), /factory-001-export/);
});

test("a refused guard on an existing worktree keeps it", async () => {
  const j = await queuedJob();
  await main(["job", "start", "001-export"], j.ctx());
  addBareRemote(j.repo, "upstream");
  git(j.repo, "config", "url.file:///elsewhere.insteadOf", "/factory-no-push");
  assert.equal(await main(["job", "start", "001-export"], j.ctx()), 3);
  assert.ok(existsSync(j.jobWt));
});

test("a main config.worktree while the extension is off: exit 3, nothing written", async () => {
  const l = await linked();
  writeFiles(l.repo, { ".git/config.worktree": "[core]\n\tsparseCheckout = true\n" });
  const before = read(join(l.repo, ".git/config"));
  await assert.rejects(guardPushes(l.ctx, l.wt),
    (/** @type {any} */ e) => e.code === 3 && /config\.worktree exists/.test(e.message) && /extensions\.worktreeConfig/.test(e.message));
  assert.equal(read(join(l.repo, ".git/config")), before);
  assert.ok(!existsSync(configWorktree(l.wt)));
  // Once the human turned the extension on, that file is theirs: no blocker.
  git(l.repo, "config", "extensions.worktreeConfig", "true");
  assert.equal(await guardBlocker(l.ctx, l.wt), null);
});

test("AC7 core.bare = true: the guard throws exit 3 naming core.bare and writes nothing", async () => {
  const l = await linked();
  git(l.repo, "config", "core.bare", "true");
  const config = join(l.repo, ".git/config");
  const before = read(config);
  await assert.rejects(guardPushes(l.ctx, l.wt), (/** @type {any} */ e) => e.code === 3 && /core\.bare/.test(e.message));
  assert.equal(read(config), before);
  assert.ok(!existsSync(configWorktree(l.wt)));
  assert.match(await guardBlocker(l.ctx, l.wt) ?? "", /core\.bare/);
});

test("guardBlocker is null for a normal repo", async () => {
  const l = await linked();
  assert.equal(await guardBlocker(l.ctx, l.wt), null);
  assert.equal(await guardBlocker(l.ctx, l.repo), null);
});

test("AC8 an insteadOf rewrite of the guard URL: job start exits 3 naming worktree, remote and URL, no lead", async () => {
  const j = await queuedJob();
  git(j.repo, "config", "url.file:///elsewhere.insteadOf", "/factory-no-push");
  const c = j.ctx();
  assert.equal(await main(["job", "start", "001-export", "--json"], c), 3);
  const msg = JSON.parse(c.output.at(-1) ?? "{}").error ?? "";
  assert.ok(msg.includes(j.jobWt), msg);
  assert.match(msg, /remote origin/);
  assert.match(msg, /file:\/\/\/elsewhere/);
  assert.equal(hcRuns(c.calls), 0);
  assert.equal(j.board().jobs[0].stage, "queued");
});

test("credentials in a push URL are masked in the refusal", async () => {
  const l = await linked();
  git(l.repo, "config", "url.https://user:secret@example.com/x.insteadOf", "/factory-no-push");
  await assert.rejects(guardPushes(l.ctx, l.wt), (/** @type {any} */ e) => {
    assert.equal(e.code, 3);
    assert.match(e.message, /https:\/\/\*\*\*@example\.com\/x/);
    assert.doesNotMatch(e.message + JSON.stringify(e.data), /secret|user:/);
    return true;
  });
});

test("AC9 the guard refuses the main checkout and writes nothing", async () => {
  const l = await linked({ pushurl: true });
  const config = join(l.repo, ".git/config");
  const before = read(config);
  await assert.rejects(guardPushes(l.ctx, l.repo), (/** @type {any} */ e) => e.code === 1 && /main checkout/.test(e.message));
  assert.equal(read(config), before);
  assert.ok(!existsSync(join(l.repo, ".git/config.worktree")));
});

test("AC10 guarding again changes nothing", async () => {
  const l = await linked({ pushurl: true });
  addBareRemote(l.repo, "upstream");
  await guardPushes(l.ctx, l.wt);
  const wtConfig = read(configWorktree(l.wt));
  const shared = read(join(l.repo, ".git/config"));
  assert.deepEqual((await guardPushes(l.ctx, l.wt)).sort(), ["origin", "upstream"]);
  assert.equal(read(configWorktree(l.wt)), wtConfig);
  assert.equal(read(join(l.repo, ".git/config")), shared);
});

test("AC11 git worktree remove takes the worktree config with it", async () => {
  const l = await linked({ pushurl: true });
  const urls = pushUrls(l.repo, "origin");
  await guardPushes(l.ctx, l.wt);
  const admin = gitDir(l.wt);
  assert.ok(existsSync(join(admin, "config.worktree")));
  git(l.repo, "worktree", "remove", "--force", l.wt);
  assert.ok(!existsSync(admin));
  assert.equal(pushUrls(l.repo, "origin"), urls);
});

test("pushGuardGaps: no remotes, none; an unguarded remote is a gap with its URLs", async () => {
  const repo = await makeRepo();
  const ctx = fakeCtx({ cwd: repo });
  assert.deepEqual(await pushGuardGaps(ctx, repo), []);
  const l = await linked();
  assert.deepEqual(await pushGuardGaps(l.ctx, l.wt), [{ remote: "origin", urls: [l.bare] }]);
  await guardPushes(l.ctx, l.wt);
  assert.deepEqual(await pushGuardGaps(l.ctx, l.wt), []);
});

test("a worktree without remotes: guardPushes writes nothing, not even the extension", async () => {
  const repo = await makeRepo();
  const wt = join(mkdtempSync(join(tmpdir(), "fx-wt-")), "w");
  git(repo, "worktree", "add", "-q", "-b", "factory/001-x", wt);
  const before = read(join(repo, ".git/config"));
  assert.deepEqual(await guardPushes(fakeCtx({ cwd: repo }), wt), []);
  assert.equal(read(join(repo, ".git/config")), before);
});

const FIX = "the factory needs git 2.46 or newer to block git push in its worktrees; install a newer git (Ubuntu 24.04 ships 2.43: add ppa:git-core/ppa)";
const configCalls = (/** @type {Call[]} */ calls) => calls.filter((c) => c.cmd === "git" && c.args[0] === "config");

test("min git AC4 an old git: guardPushes throws exit 3 before it reads or writes config", async () => {
  const l = await linked({ pushurl: true, gitVersion: "git version 2.45.2" });
  const config = join(l.repo, ".git/config");
  const before = read(config);
  await assert.rejects(guardPushes(l.ctx, l.wt),
    (/** @type {any} */ e) => e.code === 3 && e.message === `git 2.45.2 is too old: ${FIX}`);
  assert.equal(read(config), before);
  assert.doesNotMatch(read(config), /worktreeConfig/);
  assert.ok(!existsSync(configWorktree(l.wt)));
  assert.deepEqual(configCalls(l.ctx.calls), []);
});

test("min git AC4 an unreadable git version: exit 3, nothing written", async () => {
  const l = await linked({ gitVersion: "hello" });
  const before = read(join(l.repo, ".git/config"));
  await assert.rejects(guardPushes(l.ctx, l.wt),
    (/** @type {any} */ e) => e.code === 3 && e.message === `could not read the git version from git --version ("hello"): ${FIX}`);
  assert.equal(read(join(l.repo, ".git/config")), before);
  assert.ok(!existsSync(configWorktree(l.wt)));
  assert.deepEqual(configCalls(l.ctx.calls), []);
});

test("min git AC4 a worktree without remotes on an old git: [] and no version error", async () => {
  const repo = await makeRepo();
  const wt = join(mkdtempSync(join(tmpdir(), "fx-wt-")), "w");
  git(repo, "worktree", "add", "-q", "-b", "factory/001-x", wt);
  const before = read(join(repo, ".git/config"));
  const ctx = fakeCtx({ cwd: repo, gitVersion: "git version 2.43.0" });
  assert.deepEqual(await guardPushes(ctx, wt), []);
  assert.equal(read(join(repo, ".git/config")), before);
  assert.ok(!existsSync(configWorktree(wt)));
});

test("min git AC5 job start on an old git exits 3 before the lead, removes the new worktree, queues the job again", async () => {
  const j = await queuedJob({ gitVersion: "git version 2.43.0" });
  const c = j.ctx();
  assert.equal(await main(["job", "start", "001-export", "--json"], c), 3);
  assert.equal(JSON.parse(c.output.at(-1) ?? "{}").error, `git 2.43.0 is too old: ${FIX}`);
  assert.equal(hcRuns(c.calls), 0);
  assert.ok(!existsSync(j.jobWt));
  assert.doesNotMatch(git(j.repo, "worktree", "list"), /factory-001-export/);
  assert.equal(j.board().jobs[0].stage, "queued");
  assert.deepEqual(j.board().queue, ["001-export"]);
});

test("min git AC6 the guard calls git config get/set/unset, never the deprecated modes", async () => {
  const l = await linked({ pushurl: true });
  addBareRemote(l.repo, "upstream");
  assert.deepEqual((await guardPushes(l.ctx, l.wt)).sort(), ["origin", "upstream"]);
  assert.equal(pushUrls(l.wt, "origin"), PUSH_GUARD_URL);
  assert.equal(pushUrls(l.wt, "upstream"), PUSH_GUARD_URL);
  const calls = configCalls(l.ctx.calls);
  assert.ok(calls.length > 0);
  for (const { args } of calls) {
    assert.ok(["get", "set", "unset"].includes(args[1]), args.join(" "));
    for (const mode of ["--get", "--get-all", "--add", "--unset", "--unset-all"]) assert.ok(!args.includes(mode), args.join(" "));
  }
  // All three subcommands ran: the shared pushurl was read, reset and set, the stale worktree value unset.
  assert.deepEqual([...new Set(calls.map((c) => c.args[1]))].sort(), ["get", "set", "unset"]);
});
