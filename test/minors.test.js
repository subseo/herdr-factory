// --keep and the Phase 1 minors.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { detect } from "../src/detect/index.js";
import { mergeLocalSettings } from "../src/kit/settings.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { commit, makeRepo, writeFiles } from "./helpers/git-repo.js";
import { startedJob, lastJson } from "./helpers/job-setup.js";

const runArgs = (/** @type {{calls: {cmd: string, args: string[]}[]}} */ c) =>
  c.calls.find((x) => x.cmd === "hc" && x.args[0] === "run")?.args ?? [];

test("leads and developers start with --keep, so herdr brings them back after a reboot", async () => {
  const s = await startedJob();
  const dev = s.ctx();
  await main(["task", "start", "001-export", "t1-contract"], dev);
  assert.ok(runArgs(dev).includes("--keep"));
  await main(["job", "new", "import"], s.ctx());
  const lead = s.ctx();
  await main(["job", "start", "002-import"], lead);
  assert.ok(runArgs(lead).includes("--keep"));
});

test("status shows the board's stage once the manager owns the job", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "review" }) });
  const stageOf = async () => { const c = s.ctx(); await main(["status", "--json"], c); return lastJson(c).jobs[0].stage; };
  assert.equal(await stageOf(), "review");
  const b = s.board();
  b.jobs[0].stage = "merge-queue";
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  assert.equal(await stageOf(), "merge-queue");
});

test("a second --full is not skipped while the worktree has uncommitted changes", async () => {
  const s = await startedJob();
  commit(s.jobWt, { "src/types.ts": "b\n" });
  await main(["check", "001-export", "--full"], s.ctx());
  writeFileSync(join(s.jobWt, "src/new.ts"), "x");
  const c = s.ctx();
  await main(["check", "001-export", "--full", "--json"], c);
  assert.equal(lastJson(c).skipped, undefined);
  assert.equal(lastJson(c).n, 2);
});

test("screenshots keep their folders; task checks get their own folder", async () => {
  const shots = "mkdir -p test-results/a test-results/b && touch test-results/a/x.png test-results/b/x.png";
  const s = await startedJob({ config: { version: 1, screenshots: "test-results/**/*.png",
    components: { core: { paths: ["src/**"], test: "true", e2e: shots } } } });
  commit(s.jobWt, { "src/x.ts": "x" });
  await main(["check", "001-export", "--full"], s.ctx());
  assert.ok(existsSync(join(s.jobDir, "screenshots/a/x.png")));
  assert.ok(existsSync(join(s.jobDir, "screenshots/b/x.png")));
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  commit(s.taskWt("t1-contract"), { "src/y.ts": "y" });
  await main(["check", "001-export", "--full", "--task", "t1-contract"], s.ctx());
  assert.ok(existsSync(join(s.jobDir, "screenshots/tasks/t1-contract/a/x.png")));
  assert.ok(existsSync(join(s.jobDir, "screenshots/a/x.png")), "the job's screenshots stay");
});

test("detection quotes a subfolder with a space in cd", async () => {
  const repo = await makeRepo("repo", { "my app/package.json": JSON.stringify({ scripts: { test: "x" } }), "my app/pnpm-lock.yaml": "" });
  const { config } = await detect(fakeCtx({ cwd: repo }), repo);
  assert.match(Object.values(config.components)[0].test ?? "", /^cd 'my app' && /);
});

test("settings: a worktree folder written with ~ is not added a second time", () => {
  const mine = { permissions: { additionalDirectories: ["~/.herdr/worktrees/r"] } };
  const merged = mergeLocalSettings(mine, { repo: "/r", wtBase: "/home/u/.herdr/worktrees/r", home: "/home/u" });
  assert.deepEqual(merged.permissions.additionalDirectories, ["~/.herdr/worktrees/r", "/r/factory"]);
});

test("update keeps a hand edit quietly while the kit's version of that file is unchanged", async () => {
  const repo = await makeRepo();
  await main(["init", "--no-mod"], fakeCtx({ cwd: repo, home: join(repo, "..") }));
  writeFileSync(join(repo, "factory/.gitignore"), "mine\n");
  const c = fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.equal(await main(["update"], c), 0);
  assert.equal(existsSync(join(repo, "factory/.gitignore.kit-new")), false);
  assert.equal(readFileSync(join(repo, "factory/.gitignore"), "utf8"), "mine\n");
});
