import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { startedJob, lastJson } from "./helpers/job-setup.js";

async function withTask() {
  const s = await startedJob();
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  return s;
}

test("a task that only touches its files is merged with --no-ff and marked merged", async () => {
  const s = await withTask();
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b\n" }, "types");
  const c = s.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t1-contract", "--json"], c), 0);
  assert.equal(lastJson(c).merged, true);
  assert.equal(readFileSync(join(s.jobWt, "src/types.ts"), "utf8"), "b\n");
  assert.match(git(s.jobWt, "log", "-1", "--format=%s"), /^Merge t1-contract \(factory job 001-export\)$/);
  assert.equal(git(s.jobWt, "rev-list", "--count", "--merges", "HEAD"), "1");
  assert.equal(JSON.parse(readFileSync(join(s.jobDir, "status/lead.json"), "utf8")).tasks["t1-contract"], "merged");
});

test("files outside the task line: exit 3 with the list, nothing merged", async () => {
  const s = await withTask();
  const before = git(s.jobWt, "rev-parse", "HEAD");
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b\n", "ui/other.ts": "x", "README.md": "y" }, "too much");
  const c = s.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t1-contract", "--json"], c), 3);
  assert.deepEqual(lastJson(c).foreign, ["README.md", "ui/other.ts"]);
  assert.match(c.output.join("\n"), /If they belong to the task, add them to its line in plan.md and run factory task merge again/);
  assert.equal(git(s.jobWt, "rev-parse", "HEAD"), before);
});

test("a conflict: exit 3 with the files, the job worktree is clean again", async () => {
  const s = await withTask();
  commit(s.taskWt("t1-contract"), { "src/types.ts": "task\n" }, "task side");
  commit(s.jobWt, { "src/types.ts": "job\n" }, "job side");
  const before = git(s.jobWt, "rev-parse", "HEAD");
  const c = s.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t1-contract", "--json"], c), 3);
  assert.deepEqual(lastJson(c).conflicts, ["src/types.ts"]);
  assert.equal(git(s.jobWt, "status", "--porcelain"), "");
  assert.equal(git(s.jobWt, "rev-parse", "HEAD"), before);
});

const PENDING = { text: "t1-contract done – details in JOB/tasks/t1-contract.md", to: "lead-001", since: "2026-12-10T11:00:00.000Z", tries: 6, error: "x" };

test("AC7 task merge clears the developer's pendingReport and keeps the other fields", async () => {
  const s = await withTask();
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b\n" }, "types");
  const file = join(s.jobDir, "status/developer-t1-contract.json");
  writeFiles(s.jobDir, { "status/developer-t1-contract.json": JSON.stringify({ state: "done", task: "t1-contract", pendingReport: PENDING }) });
  assert.equal(await main(["task", "merge", "001-export", "t1-contract"], s.ctx()), 0);
  const dev = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual([dev.pendingReport, dev.state, dev.task], [null, "done", "t1-contract"]);
});

test("AC7 task merge without a pendingReport does not rewrite the developer's file", async () => {
  const s = await withTask();
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b\n" }, "types");
  const text = JSON.stringify({ state: "done", task: "t1-contract", updated: "before" });
  writeFiles(s.jobDir, { "status/developer-t1-contract.json": text });
  assert.equal(await main(["task", "merge", "001-export", "t1-contract"], s.ctx()), 0);
  assert.equal(readFileSync(join(s.jobDir, "status/developer-t1-contract.json"), "utf8"), text);
});

test("S job: files the task's checks left are not changes outside the task line", async () => {
  const config = { version: 1, components: { core: { paths: ["src/**"], test: "echo ok > test-out.txt" } } };
  const s = await startedJob({ config, plan: "## Tasks\n- t1-contract | core | after: - | src/types.ts\n" });
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ size: "S" }) });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  assert.equal(await main(["check", "001-export", "--task", "t1-contract"], s.ctx()), 0);
  const c = s.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t1-contract", "--json"], c), 0, c.errors.join(""));
  writeFiles(s.jobWt, { "other.ts": "x" });
  const d = s.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t1-contract", "--json"], d), 3);
  assert.match(lastJson(d).error, /outside its task line \(src\/types\.ts\): other\.ts\./);
});

const HOTSPOT = { version: 1, hotspots: ["src/schema.ts"], components: { core: { paths: ["src/**"], test: "true" }, ui: { paths: ["ui/**"], test: "true" } } };

test("less-waiting AC13 task merge takes files of the task's own component that no other task names", async () => {
  const s = await startedJob({ config: HOTSPOT });
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b\n", "src/types.test.ts": "t\n", "factory/components/core.md": "# core\n" }, "with test");
  const c = s.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t1-contract", "--json"], c), 0, c.errors.join(""));
  assert.deepEqual(lastJson(c).accepted, ["factory/components/core.md", "src/types.test.ts"]);
  const t = await startedJob({ config: HOTSPOT });
  await main(["task", "start", "001-export", "t1-contract"], t.ctx());
  commit(t.taskWt("t1-contract"), { "src/types.ts": "b\n", "src/types.test.ts": "t\n" }, "with test");
  const d = t.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t1-contract"], d), 0);
  assert.match(d.output.join("\n"), /^accepted outside the task line: src\/types\.test\.ts$/m);
});

test("less-waiting AC13 task merge refuses another task's file, a hotspot, another component's file and other factory files", async () => {
  const s = await startedJob({ config: HOTSPOT });
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b\n", "src/api/x.ts": "x", "src/schema.ts": "s", "ui/a.ts": "u",
    "factory/decisions.md": "d", "factory/components/ui.md": "u" }, "too much");
  const c = s.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t1-contract", "--json"], c), 3);
  assert.deepEqual(lastJson(c).foreign, ["factory/components/ui.md", "factory/decisions.md", "src/api/x.ts", "src/schema.ts", "ui/a.ts"]);
});

test("less-waiting AC15 task start of a new component's task before the task that adds it is merged: exit 3 naming it", async () => {
  const plan = "## Tasks\n- t1-contract | core | after: - | factory/project.json, src/types.ts\n- t2-web | web | after: - | web/**\n";
  const s = await startedJob({ plan });
  const c = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t2-web", "--json"], c), 3);
  assert.match(lastJson(c).error, /^t2-web needs component web, which t1-contract adds: merge t1-contract first$/);
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  const withWeb = { version: 1, components: { core: { paths: ["src/**"], test: "true" }, ui: { paths: ["ui/**"], test: "true" }, web: { paths: ["web/**"], test: "true" } } };
  commit(s.taskWt("t1-contract"), { "factory/project.json": JSON.stringify(withWeb), "src/types.ts": "b\n" }, "add web");
  assert.equal(await main(["task", "merge", "001-export", "t1-contract"], s.ctx()), 0);
  const d = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t2-web", "--json"], d), 0, d.errors.join(""));
});

test("less-waiting AC15 a component no task adds is still exit 2", async () => {
  const s = await startedJob({ plan: "## Tasks\n- t1-web | web | after: - | web/**\n" });
  const c = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-web", "--json"], c), 2);
  assert.match(lastJson(c).error, /component "web" is not in factory\/project.json/);
});

test("less-waiting review: task merge never takes dot paths (kit hooks, settings, .gitattributes) from a component that owns **", async () => {
  const all = { version: 1, components: { app: { paths: ["**"], test: "true" } } };
  const s = await startedJob({ config: all, plan: "## Tasks\n- t1-contract | app | after: - | src/types.ts\n" });
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b\n", ".claude/settings.json": "{}", ".gitattributes": "* text\n", "lib/ok.ts": "x" }, "dots");
  const c = s.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t1-contract", "--json"], c), 3);
  assert.deepEqual(lastJson(c).foreign, [".claude/settings.json", ".gitattributes"]);
});

test("task merge refuses a manifest or lockfile the task line does not list, without any hotspots key", async () => {
  const config = { version: 1, components: { core: { paths: ["**"], test: "true" } } };
  const changed = { "src/types.ts": "b\n", "package.json": "{}", "lib/Cargo.toml": "x" };
  const merge = async (/** @type {string} */ files) => {
    const s = await startedJob({ config, plan: `## Tasks\n- t1-contract | core | after: - | ${files}\n` });
    await main(["task", "start", "001-export", "t1-contract"], s.ctx());
    commit(s.taskWt("t1-contract"), changed, "with manifests");
    const c = s.ctx();
    return { code: await main(["task", "merge", "001-export", "t1-contract", "--json"], c), r: lastJson(c) };
  };
  const unlisted = await merge("src/types.ts");
  assert.equal(unlisted.code, 3);
  assert.deepEqual(unlisted.r.foreign, ["lib/Cargo.toml", "package.json"]);
  assert.equal((await merge("src/types.ts, package.json, lib/Cargo.toml")).code, 0);
});

test("AC8 task merge leaves a merge that is still open in the job worktree alone", async () => {
  const s = await withTask();
  commit(s.taskWt("t1-contract"), { "src/types.ts": "task\n" });
  commit(s.jobWt, { "src/types.ts": "job\n" });
  assert.throws(() => git(s.jobWt, "merge", "factory/001-export-t1-contract"));
  writeFiles(s.jobWt, { "src/types.ts": "half solved\n" });
  const c = s.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t1-contract"], c), 3);
  assert.match(c.errors.join(), /^a git merge is still open in .*factory-001-export: finish it/);
  assert.equal(readFileSync(join(s.jobWt, "src/types.ts"), "utf8"), "half solved\n");
  assert.ok(git(s.jobWt, "rev-parse", "MERGE_HEAD"));
});
