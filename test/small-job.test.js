import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { programOf } from "./helpers/fixtures.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { lastJson, patchJob, startedJob } from "./helpers/job-setup.js";
import { DEEPSEEK, writePresets, writeSettingsFile } from "./helpers/presets.js";

const PLAN = "## Tasks\n- t1-fix | core | after: - | src/types.ts\n";
const CONFIG = { version: 1, components: { core: { paths: ["src/**"], test: "echo core-test >> ran.txt" } } };

async function smallJob() {
  const s = await startedJob({ config: CONFIG, plan: PLAN });
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ size: "S", type: "bugfix" }) });
  return s;
}

test("task start in an S job starts the developer in the job worktree, no task branch", async () => {
  const s = await smallJob();
  const c = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-fix", "--json"], c), 0);
  const run = c.calls.find((x) => x.cmd === "hc" && x.args[0] === "run");
  assert.equal(run?.args[run.args.indexOf("--cwd") + 1], s.jobWt);
  assert.equal(lastJson(c).worktree, s.jobWt);
  assert.equal(git(s.repo, "branch", "--list", "factory/001-export-t1-fix"), "");
  assert.equal(JSON.parse(readFileSync(join(s.jobDir, "status/lead.json"), "utf8")).size, "S");
});

test("task merge in an S job marks merged and refuses foreign files", async () => {
  const s = await smallJob();
  await main(["task", "start", "001-export", "t1-fix"], s.ctx());
  commit(s.jobWt, { "src/types.ts": "fixed\n" }, "fix");
  const c = s.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t1-fix", "--json"], c), 0);
  assert.deepEqual([lastJson(c).merged, lastJson(c).sha], [true, git(s.jobWt, "rev-parse", "HEAD")]);
  assert.equal(JSON.parse(readFileSync(join(s.jobDir, "status/lead.json"), "utf8")).tasks["t1-fix"], "merged");

  const t = await smallJob();
  await main(["task", "start", "001-export", "t1-fix"], t.ctx());
  commit(t.jobWt, { "src/types.ts": "fixed\n", "ui/other.ts": "x" }, "too much");
  const d = t.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t1-fix", "--json"], d), 3);
  assert.deepEqual(lastJson(d).foreign, ["ui/other.ts"]);
});

test("check --task in an S job runs in the job worktree", async () => {
  const s = await smallJob();
  commit(s.jobWt, { "src/types.ts": "fixed\n" }, "fix");
  assert.equal(await main(["check", "001-export", "--task", "t1-fix"], s.ctx()), 0);
  assert.equal(readFileSync(join(s.jobWt, "ran.txt"), "utf8"), "core-test\n");
});

test("in a repo without components the skeleton task may name any component", async () => {
  const s = await startedJob({ config: { version: 1, components: {} }, plan: "## Tasks\n- t1-skeleton | app | after: - | **\n" });
  assert.equal(await main(["task", "start", "001-export", "t1-skeleton"], s.ctx()), 0);
});

test("AC12: in an S job a pi developer runs in the job worktree with its factory-developer.md, trusted there", async () => {
  const dev = "---\nname: factory-developer\nmodel: opus\n---\nSmall job developer.\n";
  const s = await startedJob({ config: CONFIG, plan: PLAN, files: { ".claude/agents/factory-developer.md": dev } });
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ size: "S", type: "bugfix" }) });
  writePresets(s.home, DEEPSEEK);
  writeSettingsFile(s.home, { pi: true });
  writeFiles(s.repo, { "factory/board.json": JSON.stringify({ ...s.board(), jobs: [{ ...s.board().jobs[0], stage: "build", preset: "DeepSeek" }] }) });
  const c = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-fix"], c), 0);
  const run = c.calls.find((x) => x.cmd === "hc" && x.args[0] === "run")?.args ?? [];
  assert.equal(run[run.indexOf("--cwd") + 1], s.jobWt);
  assert.deepEqual(programOf(run).slice(0, -3),
    ["pi", "--model", "openrouter/~deepseek/deepseek-flash-latest", "--append-system-prompt", "Small job developer."]);
  assert.deepEqual([run.at(-3), /confirmProjectAgents: false/.test(run.at(-2) ?? "")], ["--append-system-prompt", true]);
  assert.deepEqual(JSON.parse(readFileSync(join(s.home, ".pi/agent/trust.json"), "utf8")), { [s.jobWt]: true });
});

test("AC7 task merge in an S job clears the developer's pendingReport; without one the file stays as it is", async () => {
  const s = await smallJob();
  await main(["task", "start", "001-export", "t1-fix"], s.ctx());
  commit(s.jobWt, { "src/types.ts": "fixed\n" }, "fix");
  const file = join(s.jobDir, "status/developer-t1-fix.json");
  writeFiles(s.jobDir, { "status/developer-t1-fix.json": JSON.stringify({ state: "done", task: "t1-fix",
    pendingReport: { text: "t1-fix done", to: "lead-001", since: "2026-12-10T11:00:00.000Z", tries: 6, error: "x" } }) });
  assert.equal(await main(["task", "merge", "001-export", "t1-fix"], s.ctx()), 0);
  const dev = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual([dev.pendingReport, dev.state, dev.task], [null, "done", "t1-fix"]);

  const text = JSON.stringify({ state: "done", task: "t1-fix", updated: "before" });
  writeFiles(s.jobDir, { "status/developer-t1-fix.json": text });
  assert.equal(await main(["task", "merge", "001-export", "t1-fix"], s.ctx()), 0);
  assert.equal(readFileSync(file, "utf8"), text);
});

/** An S job whose developer has started and committed, then grown to M. @param {string} [plan] the plan after it grew */
async function grownJob(plan) {
  const s = await smallJob();
  assert.equal(await main(["task", "start", "001-export", "t1-fix"], s.ctx()), 0);
  commit(s.jobWt, { "src/types.ts": "fixed\n" }, "fix");
  assert.equal(await main(["status", "set", "001-export", "lead", "size=M"], s.ctx()), 0);
  if (plan) writeFiles(s.jobDir, { "plan.md": plan });
  return s;
}

test("a task that began in the job worktree stays there when the job grows: check, test, live, a second start and the merge", async () => {
  const s = await grownJob();
  for (const args of [["check", "001-export", "--task", "t1-fix"],
    ["test", "001-export", "--task", "t1-fix", "--", "pwd > test.txt"], ["live", "001-export", "--task", "t1-fix", "--", "pwd > live.txt"]]) {
    const c = s.ctx();
    assert.equal(await main(args, c), 0, [...c.output, ...c.errors].join("\n"));
  }
  assert.equal(readFileSync(join(s.jobWt, "ran.txt"), "utf8"), "core-test\n");
  assert.deepEqual(["test.txt", "live.txt"].map((f) => readFileSync(join(s.jobWt, f), "utf8")), [`${s.jobWt}\n`, `${s.jobWt}\n`]);
  for (const f of ["ran.txt", "test.txt", "live.txt"]) rmSync(join(s.jobWt, f));

  const again = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-fix", "--json"], again), 0);
  assert.deepEqual([lastJson(again).worktree, lastJson(again).resumed], [s.jobWt, true]);
  const c = s.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t1-fix", "--json"], c), 0);
  assert.deepEqual([lastJson(c).merged, lastJson(c).files], [true, ["src/types.ts"]]);
  assert.equal(git(s.repo, "branch", "--list", "factory/001-export-t1-fix"), "");
});

test("a grown job's task in the job worktree still answers for its own files, not for those of a task merged meanwhile", async () => {
  const s = await grownJob(`${PLAN}- t2-more | core | after: - | src/more.ts\n`);
  const started = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t2-more", "--json"], started), 0);
  assert.equal(lastJson(started).worktree, s.taskWt("t2-more"));
  commit(s.taskWt("t2-more"), { "src/more.ts": "more\n" }, "more");
  assert.equal(await main(["task", "merge", "001-export", "t2-more"], s.ctx()), 0);
  const c = s.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t1-fix", "--json"], c), 0, [...c.output, ...c.errors].join("\n"));
  assert.deepEqual(lastJson(c).files, ["src/types.ts"]);

  commit(s.jobWt, { "ui/other.ts": "x" }, "too much");
  const d = s.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t1-fix", "--json"], d), 3);
  assert.deepEqual(lastJson(d).foreign, ["ui/other.ts"]);
  rmSync(join(s.jobWt, "ui/other.ts"));
  commit(s.jobWt, {}, "taken back");
  writeFiles(s.jobWt, { "src/more.ts": "changed by t1\n" });
  const e = s.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t1-fix", "--json"], e), 3);
  assert.deepEqual(lastJson(e).foreign, ["src/more.ts"]);
});

test("a job that grew before its task started gives the task a worktree of its own, as before", async () => {
  const s = await smallJob();
  assert.equal(await main(["status", "set", "001-export", "lead", "size=M"], s.ctx()), 0);
  const c = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-fix", "--json"], c), 0);
  assert.equal(lastJson(c).worktree, s.taskWt("t1-fix"));
});

/** factory task merge of t1-fix: exit code and its foreign files. @param {any} s */
async function mergeT1(s) {
  const c = s.ctx();
  const code = await main(["task", "merge", "001-export", "t1-fix", "--json"], c);
  return [code, lastJson(c).foreign ?? []];
}

test("no merge hides a foreign file of a grown job's task: not that of a base job, not one of a branch made by hand, and a renamed one counts", async () => {
  const based = await grownJob();
  commit(based.jobWt, { "ui/other.ts": "x" }, "too much");
  git(based.jobWt, "checkout", "-q", "-b", "other", "main");
  commit(based.jobWt, { "src/base.ts": "1\n" });
  const sha = git(based.jobWt, "rev-parse", "HEAD");
  git(based.jobWt, "checkout", "-q", "factory/001-export");
  git(based.jobWt, "merge", "-q", "--no-ff", "-m", "Merge 002-import (in review)", "other");
  patchJob(based, (j) => { j.basedOn = { job: "002-import", sha }; });
  assert.deepEqual(await mergeT1(based), [3, ["ui/other.ts"]]);

  const side = await grownJob();
  git(side.jobWt, "checkout", "-q", "-b", "side");
  commit(side.jobWt, { "ui/other.ts": "x" }, "aside");
  git(side.jobWt, "checkout", "-q", "factory/001-export");
  git(side.jobWt, "merge", "-q", "--no-ff", "-m", "aside", "side");
  assert.deepEqual(await mergeT1(side), [3, ["ui/other.ts"]]);

  const renamed = await startedJob({ config: CONFIG, plan: PLAN, files: { "ui/old.ts": "a file with a name\n" } });
  writeFiles(renamed.jobDir, { "status/lead.json": JSON.stringify({ size: "S", type: "bugfix" }) });
  await main(["task", "start", "001-export", "t1-fix"], renamed.ctx());
  await main(["status", "set", "001-export", "lead", "size=M"], renamed.ctx());
  git(renamed.jobWt, "mv", "ui/old.ts", "src/new.ts");
  assert.deepEqual(await mergeT1(renamed), [3, ["ui/old.ts"]]);
});

test("a file the task in the job worktree took back does not count against it once its own task brings it", async () => {
  const s = await grownJob(`${PLAN}- t2-more | core | after: - | src/more.ts\n`);
  commit(s.jobWt, { "src/more.ts": "t1\n" }, "too much");
  git(s.jobWt, "rm", "-q", "src/more.ts");
  git(s.jobWt, "commit", "-q", "-m", "taken back");
  await main(["task", "start", "001-export", "t2-more"], s.ctx());
  commit(s.taskWt("t2-more"), { "src/more.ts": "more\n" }, "more");
  assert.equal(await main(["task", "merge", "001-export", "t2-more"], s.ctx()), 0);
  assert.deepEqual(await mergeT1(s), [0, []]);
});

test("a second merge of a task with nothing new takes no commit of a grown job's own task out of its answer", async () => {
  const s = await grownJob(`${PLAN}- t2-more | core | after: - | src/more.ts\n`);
  await main(["task", "start", "001-export", "t2-more"], s.ctx());
  commit(s.taskWt("t2-more"), { "src/more.ts": "more\n" }, "more");
  const merge = () => main(["task", "merge", "001-export", "t2-more"], s.ctx());
  assert.equal(await merge(), 0);
  commit(s.jobWt, { "ui/other.ts": "x" }, "too much");
  assert.deepEqual(await mergeT1(s), [3, ["ui/other.ts"]]);
  const merges = s.board().jobs[0].taskMerges;
  // git says "Already up to date": HEAD is a commit of t1.
  assert.equal(await merge(), 0);
  assert.deepEqual(s.board().jobs[0].taskMerges, merges);
  assert.deepEqual(await mergeT1(s), [3, ["ui/other.ts"]]);
});

test("what main changed in a file another task brought is not taken for a change of the grown job's own task, but its own commit on a branch is", async () => {
  const s = await grownJob(`${PLAN}- t2-more | core | after: - | src/more.ts\n`), lines = (/** @type {string} */ top, /** @type {string} */ end) => `${top}\n${"same\n".repeat(20)}${end}\n`;
  commit(s.repo, { "src/more.ts": lines("a", "z") }, "more on main");
  git(s.jobWt, "merge", "-q", "--no-edit", "main");
  await main(["task", "start", "001-export", "t2-more"], s.ctx());
  commit(s.taskWt("t2-more"), { "src/more.ts": lines("t2", "z") }, "more");
  assert.equal(await main(["task", "merge", "001-export", "t2-more"], s.ctx()), 0);
  commit(s.repo, { "src/more.ts": lines("a", "main") }, "main goes on");
  git(s.jobWt, "merge", "-q", "--no-edit", "main");
  assert.deepEqual(await mergeT1(s), [0, []]);
  git(s.jobWt, "checkout", "-q", "-b", "side");
  commit(s.jobWt, { "src/more.ts": lines("t1", "main") }, "aside");
  git(s.jobWt, "checkout", "-q", "factory/001-export");
  git(s.jobWt, "merge", "-q", "--no-ff", "-m", "aside", "side");
  assert.deepEqual(await mergeT1(s), [3, ["src/more.ts"]]);
});

/** A grown job with two more tasks in src/more.ts, one after the other. @param {Record<string, string>} [files] what t1 commits before any of them starts */
async function threeTasks(files) {
  const s = await grownJob(`${PLAN}- t2-more | core | after: - | src/more.ts\n- t3-last | core | after: t2-more | src/more.ts, src/last.ts\n`);
  if (files) commit(s.jobWt, files, "t1 in a file of t2");
  const bring = async (/** @type {string} */ id, /** @type {Record<string, string>} */ more, between = () => {}) => {
    assert.equal(await main(["task", "start", "001-export", id], s.ctx()), 0);
    commit(s.taskWt(id), more, id);
    between();
    assert.equal(await main(["task", "merge", "001-export", id], s.ctx()), 0);
  };
  return { s, bring };
}
const more = (/** @type {string} */ top, /** @type {string} */ end) => `${top}\n${"same\n".repeat(20)}${end}\n`;

test("a grown job's own task answers for its change in a file another task brings, whenever it was made", async () => {
  // Before the other task starts, so its branch has the change too.
  const before = await threeTasks({ "src/more.ts": more("t1", "z") });
  await before.bring("t2-more", { "src/more.ts": more("t1", "t2") });
  assert.deepEqual(await mergeT1(before.s), [3, ["src/more.ts"]]);

  // While the other task is built: git combines both.
  const during = await threeTasks({ "src/more.ts": more("a", "z") });
  await during.bring("t2-more", { "src/more.ts": more("a", "t2") }, () => { commit(during.s.jobWt, { "src/more.ts": more("t1", "z") }, "t1 meanwhile"); });
  assert.deepEqual(await mergeT1(during.s), [3, ["src/more.ts"]]);

  // After it, and then a third task starts from that state and changes the file too.
  const after = await threeTasks();
  await after.bring("t2-more", { "src/more.ts": more("a", "z") });
  commit(after.s.jobWt, { "src/more.ts": more("t1", "z") }, "t1 later");
  await after.bring("t3-last", { "src/more.ts": more("t1", "t3"), "src/last.ts": "1\n" });
  assert.deepEqual(await mergeT1(after.s), [3, ["src/more.ts"]]);
});

test("a file that only other tasks changed, one after the other, does not count against the task in the job worktree", async () => {
  const { s, bring } = await threeTasks();
  await bring("t2-more", { "src/more.ts": more("t2", "z") });
  await bring("t3-last", { "src/more.ts": more("t2", "t3"), "src/last.ts": "1\n" });
  assert.deepEqual(await mergeT1(s), [0, []]);
});
