// The points left open after Phase 2 (docs/design.md, "Offen nach Phase 2").
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { commit, makeRepo, writeFiles } from "./helpers/git-repo.js";
import { CONFIG, lastJson, startedJob } from "./helpers/job-setup.js";

const read = (/** @type {string} */ p) => readFileSync(p, "utf8");

test("reviewers read the job worktree's project.json: the skeleton job gets the reviewers it sets up", async () => {
  const s = await startedJob({ config: { version: 1 } });
  commit(s.jobWt, {
    "factory/project.json": JSON.stringify({ version: 1, components: { ui: { paths: ["ui/**"], test: "true" } },
      reviewers: { code: { always: true }, architecture: { always: true }, ux: { paths: ["ui/**"] } } }),
    "ui/src/a.css": "x",
  });
  const c = s.ctx();
  assert.equal(await main(["reviewers", "001-export", "1", "--json"], c), 0);
  assert.ok(lastJson(c).picked.some((/** @type {any} */ p) => p.key === "ux"));
});

test("round 2 adds a reviewer the new diff needs, and keeps round 1's", async () => {
  const s = await startedJob({ config: { ...CONFIG, reviewers: { code: { always: true }, security: { paths: ["src/api/**"] },
    ux: { paths: ["ui/**"] } } } });
  commit(s.jobWt, { "ui/a.css": "x" });
  await main(["reviewers", "001-export", "1"], s.ctx());
  commit(s.jobWt, { "src/api/x.ts": "x" });
  const c = s.ctx();
  await main(["reviewers", "001-export", "2", "--json"], c);
  const picked = lastJson(c).picked.map((/** @type {any} */ p) => p.key);
  assert.deepEqual(picked, ["security", "ux", "code"]);
});

test("gate refuses a job that changes the main branch's check commands", async () => {
  const s = await startedJob();
  commit(s.jobWt, { "factory/project.json": JSON.stringify({ version: 1, components: {
    core: { paths: ["src/**"], test: "echo skipped" }, ui: { paths: ["ui/**"], test: "true" } } }) });
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  assert.ok(lastJson(c).problems.some((/** @type {string} */ p) => /factory\/project\.json/.test(p) && /core\.test/.test(p)), lastJson(c).problems.join("\n"));
});

test("gate lets a job add a component or a gate step", async () => {
  const s = await startedJob();
  commit(s.jobWt, { "factory/project.json": JSON.stringify({ ...CONFIG, gate: ["true"],
    components: { ...CONFIG.components, cli: { paths: ["cli/**"], test: "true" } } }) });
  const c = s.ctx();
  await main(["gate", "001-export", "--json"], c);
  assert.ok(!lastJson(c).problems.some((/** @type {string} */ p) => /project\.json/.test(p)), lastJson(c).problems.join("\n"));
});

test("gate lets the walking skeleton write the first commands", async () => {
  const s = await startedJob({ config: { version: 1 } });
  commit(s.jobWt, { "factory/project.json": JSON.stringify(CONFIG) });
  const c = s.ctx();
  await main(["gate", "001-export", "--json"], c);
  assert.ok(!lastJson(c).problems.some((/** @type {string} */ p) => /project\.json/.test(p)));
});

test("a small job with two task lines is refused at task start", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ size: "S" }) });
  const c = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], c), 2);
  assert.match(c.errors.join(""), /small job has 2 task lines/);
  assert.match(c.errors.join(""), /merge them, or make it M: factory status set 001-export lead size=M/);
});

test("two job starts at once take one slot each, never more than maxParallel", async () => {
  const s = await startedJob({ config: { ...CONFIG, maxParallel: 2 } });
  await main(["job", "new", "second"], s.ctx());
  await main(["job", "new", "third"], s.ctx());
  const codes = await Promise.all([main(["job", "start", "002-second"], s.ctx()), main(["job", "start", "003-third"], s.ctx())]);
  assert.deepEqual([...codes].sort(), [0, 3]);
  assert.equal(s.board().jobs.filter((/** @type {any} */ j) => j.stage !== "queued").length, 2);
  assert.ok(!existsSync(join(s.repo, "factory/board.json.lock")));
});

test("init in a folder inside another repo refuses and sets up nothing", async () => {
  const outer = await makeRepo();
  const sub = join(outer, "tools/new");
  mkdirSync(sub, { recursive: true });
  const c = fakeCtx({ cwd: sub, home: join(outer, "..") });
  assert.equal(await main(["init", "--no-mod"], c), 2);
  assert.match(c.errors.join(""), /inside the git repo/);
  assert.ok(!existsSync(join(outer, "factory")));
});

test("a manual factory next before the walking skeleton refuses", async () => {
  const repo = await makeRepo("r", { "factory/project.json": JSON.stringify({ version: 1 }), "factory/backlog.md": "- [ ] export\n" });
  const c = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t2y" } });
  assert.equal(await main(["next"], c), 3);
  assert.match(c.errors.join(""), /walking skeleton/);
  assert.equal(read(join(repo, "factory/backlog.md")), "- [ ] export\n");
});

test("init and update keep .kit-new files of .claude out of git", async () => {
  const repo = await makeRepo();
  writeFiles(repo, { ".claude/.gitignore": "settings.local.json\n" });
  const c = fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.equal(await main(["init", "--no-mod"], c), 0);
  assert.equal(await main(["update"], fakeCtx({ cwd: repo, home: join(repo, "..") })), 0);
  assert.equal(read(join(repo, ".claude/.gitignore")), "settings.local.json\n*.kit-new\nsettings.local.json.*.tmp\n/.claude-plugin/\n");
});

test("the panel lists job files without GNU-only find options", () => {
  assert.doesNotMatch(read(new URL("../mod/main.js", import.meta.url).pathname), /-printf/);
});

test("docs: screenshots/tasks, the S worktree, the late go comes from factory merge", () => {
  const t = (/** @type {string} */ p) => read(new URL(`../templates/${p}`, import.meta.url).pathname);
  assert.match(t("factory/README.md"), /screenshots\/tasks\//);
  assert.match(t("claude/agents/factory-lead.md"), /size S.{0,80}job worktree/is);
  assert.match(t("claude/skills/factory/SKILL.md"), /CLI sends a waiting lead its `go` when the other job is in review or no longer blocks/);
});

test("gate compares with the commit the job started from: a component main gained meanwhile is no removal", async () => {
  const s = await startedJob();
  commit(s.repo, { "factory/project.json": JSON.stringify({ ...CONFIG, components: { ...CONFIG.components,
    api: { paths: ["api/**"], test: "true" } } }) });
  const c = s.ctx();
  await main(["gate", "001-export", "--json"], c);
  assert.ok(!lastJson(c).problems.some((/** @type {string} */ p) => /project\.json/.test(p)), lastJson(c).problems.join("\n"));
});

test("gate flags a job that changes mainBranch or drops a hotspot", async () => {
  const s = await startedJob({ config: { ...CONFIG, hotspots: ["package.json", "src/types.ts"] } });
  commit(s.jobWt, { "factory/project.json": JSON.stringify({ ...CONFIG, mainBranch: "factory/001-export", hotspots: ["package.json"] }) });
  const c = s.ctx();
  await main(["gate", "001-export", "--json"], c);
  const p = lastJson(c).problems.find((/** @type {string} */ x) => /project\.json/.test(x)) ?? "";
  assert.match(p, /mainBranch/);
  assert.match(p, /hotspots/);
});

test("a failed lead start puts the job back in the queue", async () => {
  const s = await startedJob({ config: { ...CONFIG, maxParallel: 2 } });
  await main(["job", "new", "second"], s.ctx());
  const c = s.ctx({ responses: { hc: { run: { code: 1, stdout: "", stderr: "boom" }, ls: { code: 0, stdout: '{"terminals":[]}', stderr: "" } } } });
  assert.notEqual(await main(["job", "start", "002-second"], c), 0);
  const j = s.board().jobs.find((/** @type {any} */ x) => x.id === "002-second");
  assert.equal(j.stage, "queued");
  assert.ok(s.board().queue.includes("002-second"));
});

test("a task may use a component its own job adds", async () => {
  const s = await startedJob({ plan: "## Tasks\n- t1-cli | cli | after: - | cli/*\n" });
  commit(s.jobWt, { "factory/project.json": JSON.stringify({ ...CONFIG, components: { ...CONFIG.components,
    cli: { paths: ["cli/**"], test: "true" } } }) });
  assert.equal(await main(["task", "start", "001-export", "t1-cli"], s.ctx()), 0);
});
