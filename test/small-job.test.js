import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { programOf } from "./helpers/fixtures.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { startedJob, lastJson } from "./helpers/job-setup.js";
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
