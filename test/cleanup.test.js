import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { main } from "../src/cli.js";
import { cleanupJob } from "../src/commands/cleanup.js";
import { commit, git } from "./helpers/git-repo.js";
import { startedJob, lastJson } from "./helpers/job-setup.js";

const LIVE = [
  { address: "t40", name: "lead-001", state: "live", status: "idle" },
  { address: "t41", name: "dev-001-t1-contract", state: "live", status: "idle" },
  { address: "t42", name: "tests-001", state: "live" },
  { address: "t43", name: "dev-002-t1-x", state: "live" },
];
const PLAN = "## Tasks\n- t1-contract | core | after: - | src/types.ts\n- t2-api | core | after: - | src/api/*\n";

async function twoTasks() {
  const s = await startedJob({ plan: PLAN });
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  await main(["task", "start", "001-export", "t2-api"], s.ctx());
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b\n" });
  await main(["task", "merge", "001-export", "t1-contract"], s.ctx());
  return s;
}
const ctxLive = (/** @type {Awaited<ReturnType<typeof twoTasks>>} */ s, /** @type {{code: number, stdout: string, stderr: string}} */ herdrDo = { code: 0, stdout: "", stderr: "" }) =>
  s.ctx({ responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals: LIVE }), stderr: "" } }, "herdr-app": { do: herdrDo } } });
const hcCalls = (/** @type {{calls: {cmd: string, args: string[]}[]}} */ c) =>
  c.calls.filter((x) => x.cmd === "hc" && x.args[0] !== "ls").map((x) => x.args.join(" "));

test("cleanup ends the job's developers and test terminals, removes clean task worktrees, keeps dirty ones", async () => {
  const s = await twoTasks();
  writeFileSync(join(s.taskWt("t2-api"), "wip.txt"), "uncommitted");
  const c = ctxLive(s);
  assert.equal(await main(["cleanup", "001-export", "--json"], c), 0);
  assert.deepEqual(hcCalls(c), ["kill dev-001-t1-contract", "rm dev-001-t1-contract", "kill tests-001", "rm tests-001"]);
  const r = lastJson(c);
  assert.deepEqual(r.removedWorktrees, [s.taskWt("t1-contract")]);
  assert.deepEqual(r.kept, [{ path: s.taskWt("t2-api"), why: "uncommitted changes" }]);
  assert.equal(existsSync(s.taskWt("t1-contract")), false);
  assert.ok(existsSync(join(s.taskWt("t2-api"), "wip.txt")));
  assert.equal(git(s.repo, "branch", "--list", "factory/001-export-t1-contract"), "");
});

/** The worktree of t1 with an ignored folder git may not empty, as a container's user leaves it; `find` (chmod) is of no use on it.
 *  @param {import("node:test").TestContext} t @param {(path: string) => void} podman */
async function containerFiles(t, podman) {
  const s = await twoTasks(), wt = s.taskWt("t1-contract"), box = join(wt, "box/overlay");
  writeFileSync(join(s.repo, ".git/info/exclude"), "box/\n");
  mkdirSync(box, { recursive: true });
  writeFileSync(join(box, "x"), "x");
  chmodSync(box, 0o500);
  t.after(() => { if (existsSync(box)) chmodSync(box, 0o700); });
  const c = s.ctx({ responses: { hc: { ls: { code: 0, stdout: '{"terminals":[]}', stderr: "" } },
    timeout: { 600: (/** @type {string[]} */ args) => { podman(/** @type {string} */ (args.at(-1))); return { code: 0, stdout: "", stderr: "" }; } } } });
  const { run } = c;
  c.run = async (cmd, args, opts) => cmd === "find" ? { code: 1, stdout: "", stderr: "" } : run(cmd, args, opts);
  assert.equal(await main(["cleanup", "001-export", "--json"], c), 0);
  return { s, wt, box, r: lastJson(c) };
}

test("a worktree with files of a container's user goes whole, with its branch", async (t) => {
  /** @type {string[]} */
  const asked = [];
  const { s, wt, r } = await containerFiles(t, (path) => { asked.push(path); chmodSync(join(path, "box/overlay"), 0o700); rmSync(path, { recursive: true }); });
  assert.deepEqual(asked, [wt]);
  assert.ok(r.removedWorktrees.includes(wt) && !r.kept.length && !existsSync(wt));
  assert.equal(git(s.repo, "branch", "--list", "factory/001-export-t1-contract"), "");
});

test("a folder git may not read and does not ignore keeps the worktree whole: nobody knows what is in it", async (t) => {
  const s = await twoTasks(), wt = s.taskWt("t1-contract"), data = join(wt, "pgdata");
  mkdirSync(data);
  writeFileSync(join(data, "x"), "x");
  chmodSync(data, 0o000);
  t.after(() => chmodSync(data, 0o700));
  const c = ctxLive(s);
  assert.equal(await main(["cleanup", "001-export", "--json"], c), 0);
  const kept = lastJson(c).kept.find((/** @type {any} */ k) => k.path === wt);
  assert.match(kept.why, /^git cannot read all of it \(.*pgdata/);
  assert.ok(existsSync(join(wt, "src/types.ts")) && git(s.repo, "worktree", "list").includes(wt));
  assert.ok(!c.calls.some((x) => x.cmd === "timeout"));
});

test("when podman cannot delete them either, the folder is named, and the branch goes", async (t) => {
  const { s, wt, r } = await containerFiles(t, () => {});
  assert.deepEqual(r.kept, [{ path: wt, why: "it cannot be deleted (EACCES)", failed: true }]);
  assert.ok(!r.removedWorktrees.includes(wt) && existsSync(wt));
  assert.equal(git(s.repo, "branch", "--list", "factory/001-export-t1-contract"), "");
});

test("a worktree git refuses to remove stays whole", async () => {
  const s = await twoTasks(), wt = s.taskWt("t1-contract");
  git(s.repo, "worktree", "lock", wt);
  const c = ctxLive(s);
  assert.equal(await main(["cleanup", "001-export", "--json"], c), 0);
  assert.ok(existsSync(join(wt, "src/types.ts")));
  assert.deepEqual(lastJson(c).kept.map((/** @type {any} */ k) => k.path), [wt]);
  assert.notEqual(git(s.repo, "branch", "--list", "factory/001-export-t1-contract"), "");
});

test("an unmerged task branch is kept, not force-deleted", async () => {
  const s = await twoTasks();
  commit(s.taskWt("t2-api"), { "src/api/a.ts": "x" });
  const c = ctxLive(s);
  await main(["cleanup", "001-export", "--json"], c);
  assert.deepEqual(lastJson(c).kept, [{ path: "factory/001-export-t2-api", why: "branch not merged" }]);
  assert.notEqual(git(s.repo, "branch", "--list", "factory/001-export-t2-api"), "");
});

test("--all after the merge: also the lead, the job worktree, its branch and the space", async () => {
  const s = await twoTasks();
  git(s.repo, "merge", "-q", "--no-ff", "-m", "merge", "factory/001-export");
  const c = ctxLive(s);
  assert.equal(await main(["cleanup", "001-export", "--all", "--json"], c), 0);
  assert.ok(hcCalls(c).includes("kill lead-001"));
  assert.ok(!hcCalls(c).some((x) => x.includes("dev-002")));
  assert.equal(existsSync(s.jobWt), false);
  assert.equal(git(s.repo, "branch", "--list", "factory/001-export"), "");
  const close = c.calls.find((x) => x.cmd === "herdr-app")?.args ?? [];
  assert.deepEqual([close[1], JSON.parse(close[2])], ["space.close", { id: s.space, confirmed: true }]);
});

test("a space herdr already closed gives no warning", async () => {
  const s = await twoTasks();
  git(s.repo, "merge", "-q", "--no-ff", "-m", "merge", "factory/001-export");
  const c = ctxLive(s, { code: 1, stdout: "{\"error\": \"no space \\\"sp1\\\"\"}", stderr: "Command failed: herdr-app do space.close" });
  assert.equal(await main(["cleanup", "001-export", "--all", "--json"], c), 0);
  assert.deepEqual(lastJson(c).warnings, []);
  assert.ok(!c.output.some((l) => /space\.close/.test(l)));
});

test("another space.close failure still warns", async () => {
  const s = await twoTasks();
  git(s.repo, "merge", "-q", "--no-ff", "-m", "merge", "factory/001-export");
  const c = ctxLive(s, { code: 1, stdout: "", stderr: "boom" });
  assert.equal(await main(["cleanup", "001-export", "--all"], c), 0);
  assert.ok(c.output.some((l) => /herdr-app do space\.close: boom/.test(l)));
});

test("cleanup prunes a task worktree whose folder was deleted by hand", async () => {
  const s = await twoTasks();
  rmSync(s.taskWt("t2-api"), { recursive: true, force: true });
  const c = s.ctx();
  assert.equal(await main(["cleanup", "001-export", "--json"], c), 0);
  assert.equal(git(s.repo, "branch", "--list", "factory/001-export-t2-api"), "");
});

test("cleanupJob gives the same result the command prints", async () => {
  const s = await twoTasks();
  const r = await cleanupJob(ctxLive(s), s.repo, "001-export", { all: false });
  assert.deepEqual(r, { killed: ["dev-001-t1-contract", "tests-001"], removedWorktrees: [s.taskWt("t1-contract"), s.taskWt("t2-api")],
    cleaned: [], kept: [], warnings: [] });
});

test("--all keeps a job worktree that holds only files the checks left, and says so", async () => {
  const s = await twoTasks();
  git(s.repo, "merge", "-q", "--no-ff", "-m", "merge", "factory/001-export");
  writeFileSync(join(s.jobWt, "test-out.txt"), "ok\n");
  writeFileSync(join(s.jobDir, "check-1.json"), JSON.stringify({ n: 1, dir: s.jobWt, left: ["test-out.txt"] }));
  const c = ctxLive(s);
  assert.equal(await main(["cleanup", "001-export", "--all", "--json"], c), 0);
  assert.ok(existsSync(join(s.jobWt, "test-out.txt")));
  assert.deepEqual(lastJson(c).kept, [{ path: s.jobWt,
    why: "only files the checks left (test-out.txt): check them, then remove the worktree with git worktree remove --force" }]);
});

test("--all keeps a worktree with a real change next to the checks' files as uncommitted changes", async () => {
  const s = await twoTasks();
  git(s.repo, "merge", "-q", "--no-ff", "-m", "merge", "factory/001-export");
  writeFileSync(join(s.jobWt, "test-out.txt"), "ok\n");
  writeFileSync(join(s.jobWt, "wip.txt"), "real work\n");
  writeFileSync(join(s.jobDir, "check-1.json"), JSON.stringify({ n: 1, dir: s.jobWt, left: ["test-out.txt"] }));
  const c = ctxLive(s);
  assert.equal(await main(["cleanup", "001-export", "--all", "--json"], c), 0);
  assert.deepEqual(lastJson(c).kept, [{ path: s.jobWt, why: "uncommitted changes" }]);
});

test("cleanup after a merge replaces a broken lead.json with its final fields", async () => {
  const s = await startedJob();
  writeFileSync(join(s.jobDir, "status/lead.json"), '{"stage":"merging",}');
  const b = s.board();
  b.jobs[0].stage = "merged";
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  assert.equal(await main(["cleanup", "001-export"], ctxLive(s)), 0);
  const lead = JSON.parse(readFileSync(join(s.jobDir, "status/lead.json"), "utf8"));
  assert.deepEqual([lead.stage, lead.state], ["merged", "done"]);
});

/** A job 001-export whose board keeps the given lead name, and a context whose hc ls lists `terminals`. */
async function oldJob(/** @type {string} */ lead) {
  const s = await startedJob();
  const b = s.board();
  b.jobs[0].lead = lead;
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  const ls = (/** @type {object[]} */ terminals) => s.ctx({ responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals }), stderr: "" } } } });
  return { ...s, ls };
}

test("P4: an old-form name counts as the job's only with a cwd in its folders or without a cwd", async () => {
  const s = await oldJob("lead-001");
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], s.ctx()), 0);
  const c = s.ls([
    { address: "t1", name: "lead-001", cwd: s.jobWt, state: "live" },
    { address: "t2", name: "tests-001-t1-contract", cwd: "/other/repo-worktree", state: "live" },
    { address: "t3", name: "dev-001-t1-contract", cwd: join(s.taskWt("t1-contract"), "src"), state: "live" },
    { address: "t4", name: "tests-001", state: "live" },
    { address: "t5", name: "tests-001-x", cwd: s.repo, state: "live" },
  ]);
  assert.equal(await main(["cleanup", "001-export", "--all", "--json"], c), 0);
  assert.deepEqual(lastJson(c).killed, ["lead-001", "dev-001-t1-contract", "tests-001", "tests-001-x"]);
});

test("P4: another project's lead-001 and tests-001-x stay", async () => {
  const s = await oldJob("lead-001");
  const c = s.ls([
    { address: "t1", name: "lead-001", cwd: "/other/repo-worktree", state: "live" },
    { address: "t2", name: "tests-001-x", cwd: "/other/repo-worktree", state: "live" },
  ]);
  assert.equal(await main(["cleanup", "001-export", "--all", "--json"], c), 0);
  assert.deepEqual(lastJson(c).killed, []);
  assert.deepEqual(hcCalls(c), []);
});

test("P4 review focus 3: an hc ls without cwd keeps the name match", async () => {
  const s = await oldJob("lead-001");
  const c = s.ls([{ address: "t1", name: "lead-001", state: "live" }, { address: "t2", name: "dev-001-t1-x", state: "live" }]);
  assert.equal(await main(["cleanup", "001-export", "--all", "--json"], c), 0);
  assert.deepEqual(lastJson(c).killed, ["lead-001", "dev-001-t1-x"]);
});

test("P4: coded and old-form names of the job count in its folders; a coded name elsewhere is not ended", async () => {
  const s = await oldJob("lead-hm001");
  const c = s.ls([
    { address: "t1", name: "lead-hm001", cwd: s.jobWt, state: "live" },
    { address: "t2", name: "dev-hm001-t1-x", cwd: join(s.jobWt, "src"), state: "live" },
    { address: "t3", name: "tests-hm001", cwd: s.repo, state: "live" },
    { address: "t4", name: "tests-001", cwd: s.jobWt, state: "live" },
    { address: "t5", name: "lead-001", cwd: "/other/repo-worktree", state: "live" },
    { address: "t6", name: "lead-ab001", cwd: s.jobWt, state: "live" },
    // codes.json deleted or edited by hand: another project got hm too. Its terminals stay.
    { address: "t7", name: "dev-hm001-t2-y", cwd: "/other/repo-worktree", state: "live" },
    { address: "t8", name: "tests-hm001-t2-y", cwd: "/other/repo", state: "live" },
  ]);
  assert.equal(await main(["cleanup", "001-export", "--all", "--json"], c), 0);
  assert.deepEqual(lastJson(c).killed, ["lead-hm001", "dev-hm001-t1-x", "tests-hm001", "tests-001"]);
});

test("a terminal at the computed job worktree path that git does not list for this repo is another project's", async () => {
  const s = await oldJob("lead-mr001");
  // A repo elsewhere with the same folder name shares the worktree base: its worktree took the path.
  const moved = join(dirname(s.jobWt), "moved-001");
  git(s.repo, "worktree", "move", s.jobWt, moved);
  mkdirSync(s.jobWt);
  const c = s.ls([
    { address: "t1", name: "lead-mr001", cwd: s.jobWt, state: "live" },
    { address: "t2", name: "tests-mr001", cwd: moved, state: "live" },
  ]);
  assert.equal(await main(["cleanup", "001-export", "--all", "--json"], c), 0);
  assert.deepEqual(lastJson(c).killed, ["tests-mr001"]);
});

test("P4: without --all the lead stays, in both forms", async () => {
  const s = await oldJob("lead-hm001");
  const c = s.ls([{ address: "t1", name: "lead-hm001", state: "live" }, { address: "t2", name: "lead-001", state: "live" }]);
  assert.equal(await main(["cleanup", "001-export", "--json"], c), 0);
  assert.deepEqual(lastJson(c).killed, []);
});

test("cleanup saves the session agents' transcripts before it ends their terminals", async () => {
  const s = await twoTasks();
  const src = join(s.home, ".codex/sessions/2026/12/21/rollout-1.jsonl");
  mkdirSync(dirname(src), { recursive: true });
  writeFileSync(src, "turn 1\nturn 2\n");
  const logDir = join(s.jobDir, "log");
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(logDir, "developer-t1-contract-s1.jsonl"), JSON.stringify({ agent: "developer-t1-contract", transcript_path: src }) + "\n");
  writeFileSync(join(logDir, "developer-t1-contract-s1.transcript.jsonl"), "turn 1\n");
  const copy = join(logDir, "developer-t1-contract-s1.transcript.jsonl");
  /** @type {boolean[]} */
  const savedAtKill = [];
  const ok = { code: 0, stdout: "", stderr: "" };
  const c = s.ctx({ responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals: LIVE }), stderr: "" },
    kill: () => { savedAtKill.push(readFileSync(copy, "utf8") === "turn 1\nturn 2\n"); return ok; } } } });
  const r = await cleanupJob(c, s.repo, "001-export", { all: false });
  assert.deepEqual(savedAtKill, [true, true]);
  assert.deepEqual(r.warnings, []);
});

test("a transcript that cannot be saved is a warning, and cleanup still ends the terminals", async () => {
  const s = await twoTasks();
  const logDir = join(s.jobDir, "log");
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(logDir, "lead-s1.jsonl"), JSON.stringify({ agent: "lead", transcript_path: "/etc/passwd" }) + "\n");
  const r = await cleanupJob(ctxLive(s), s.repo, "001-export", { all: false });
  assert.deepEqual(r.killed, ["dev-001-t1-contract", "tests-001"]);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /lead-s1\.jsonl/);
  assert.equal(existsSync(join(logDir, "lead-s1.transcript.jsonl")), false);
});
