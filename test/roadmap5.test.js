// Roadmap 5: lanes by diff, lessons after every job, backlog triage; plus task dependencies from git.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { commit, git, makeRepo, writeFiles } from "./helpers/git-repo.js";
import { hcRunOutput } from "./helpers/fixtures.js";
import { CONFIG, lastJson, setManager, startedJob } from "./helpers/job-setup.js";

const read = (/** @type {string} */ p) => readFileSync(p, "utf8");
const REVIEWERS = { code: { always: true }, architecture: { always: true }, security: { paths: ["src/api/**"] }, ux: { paths: ["ui/**"] } };

/** A job ready to merge, with follow-ups and lessons. */
async function ready(/** @type {Record<string,string>} */ jobFiles, /** @type {Record<string,string>} */ files = {}) {
  const s = await startedJob({ files: { "factory/.gitignore": "jobs/\nboard.json\nlog/\n*.lock\n", ...files } });
  commit(s.jobWt, { "src/types.ts": "b\n" }, "types");
  await main(["check", "001-export", "--full"], s.ctx());
  writeFiles(s.jobDir, { "spec.md": "spec", "decision.md": "APPROVE", ...jobFiles });
  const b = s.board();
  b.jobs[0].stage = "merge-queue";
  b.mergeQueue = ["001-export"];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  return s;
}

// --- lanes ---

test("a docs-only diff gets the code reviewer in the docs lane, nobody else", async () => {
  const s = await startedJob({ config: { ...CONFIG, reviewers: REVIEWERS } });
  commit(s.jobWt, { "docs/guide.md": "x", "README.md": "y" });
  const c = s.ctx();
  await main(["reviewers", "001-export", "1", "--json"], c);
  const r = lastJson(c);
  assert.deepEqual(r.picked.map((/** @type {any} */ p) => p.key), ["code"]);
  assert.deepEqual(r.lanes, ["docs"]);
  assert.match(r.skipped.find((/** @type {any} */ x) => x.key === "architecture").why, /docs only/);
  assert.match(read(join(s.jobDir, "integration.md")), /- extra lanes: docs/);
});

test("a docs diff that changes architecture.md keeps the architect", async () => {
  const s = await startedJob({ config: { ...CONFIG, reviewers: REVIEWERS } });
  commit(s.jobWt, { "factory/architecture.md": "x" });
  const c = s.ctx();
  await main(["reviewers", "001-export", "1", "--json"], c);
  assert.deepEqual(lastJson(c).picked.map((/** @type {any} */ p) => p.key), ["code", "architecture"]);
});

test("a migration pulls in security and the architect, in the migrations lane", async () => {
  const s = await startedJob({ config: { ...CONFIG, reviewers: { code: { always: true }, security: { paths: ["src/api/**"] } } } });
  commit(s.jobWt, { "db/migrations/003_add.sql": "x", "src/a.ts": "y" });
  const c = s.ctx();
  await main(["reviewers", "001-export", "1", "--json"], c);
  const r = lastJson(c);
  assert.deepEqual(r.picked.map((/** @type {any} */ p) => p.key), ["security", "code", "architecture"]);
  assert.deepEqual(r.lanes, ["migrations"]);
  const t = s.ctx();
  await main(["reviewers", "001-export", "1"], t);
  assert.match(t.output.join("\n"), /lanes: migrations/);
});

test("perf paths from project.json give the perf lane", async () => {
  const s = await startedJob({ config: { ...CONFIG, lanes: { perf: { paths: ["src/hot/**"] } } } });
  commit(s.jobWt, { "src/hot/loop.ts": "x" });
  const c = s.ctx();
  await main(["reviewers", "001-export", "1", "--json"], c);
  assert.deepEqual(lastJson(c).lanes, ["perf"]);
});

test("project.json rejects an unknown lane", async () => {
  const { validateConfig } = await import("../src/config.js");
  assert.throws(() => validateConfig({ version: 1, lanes: { speed: { paths: ["x"] } } }), /lanes\.speed/);
});

// --- lessons ---

test("merge appends the job's lessons to factory/lessons.md and keeps the newest 40", async () => {
  const old = Array.from({ length: 40 }, (_, i) => `- old lesson ${i} (000-x)`).join("\n");
  const s = await ready({ "lessons.md": "- Vitest needs --pool=forks here\n- None.\n" }, { "factory/lessons.md": `# Lessons\n\n${old}\n` });
  assert.equal(await main(["merge", "001-export"], s.ctx()), 0);
  const text = read(join(s.repo, "factory/lessons.md"));
  assert.match(text, /^# Lessons\n/);
  assert.match(text, /^- Vitest needs --pool=forks here \(001-export\)$/m);
  assert.doesNotMatch(text, /old lesson 0 /);
  assert.match(text, /old lesson 1 /);
  assert.equal(text.split("\n").filter((l) => l.startsWith("- ")).length, 40);
  assert.ok(git(s.repo, "show", "--name-only", "--format=", "HEAD").split("\n").includes("factory/lessons.md"));
  assert.ok(git(s.repo, "show", "--name-only", "--format=", "HEAD").split("\n").includes("factory/history/001-export/lessons.md"));
});

test("merge without lessons leaves lessons.md alone", async () => {
  const s = await ready({});
  assert.equal(await main(["merge", "001-export"], s.ctx()), 0);
  assert.ok(!git(s.repo, "show", "--name-only", "--format=", "HEAD").split("\n").includes("factory/lessons.md"));
});

// --- triage ---

test("merge puts follow-ups under ## Triage as [?] lines, not as open jobs", async () => {
  const s = await ready({ "follow-ups.md": "- a.rs – x → y (review-code, round 1)\n" },
    { "factory/backlog.md": "# Backlog\n\n- [ ] Dark mode\n" });
  assert.equal(await main(["merge", "001-export"], s.ctx()), 0);
  assert.equal(read(join(s.repo, "factory/backlog.md")),
    "# Backlog\n\n- [ ] Dark mode\n\n## Triage\n\n- [?] a.rs – x → y (review-code, round 1) (from 001-export)\n");
});

/** A repo with a backlog and components, for next and triage. */
async function backlogRepo(/** @type {string} */ backlog) {
  const repo = await makeRepo("r", { "factory/project.json": JSON.stringify({ version: 1, components: { app: { paths: ["**"], test: "true" } } }),
    "factory/backlog.md": backlog });
  setManager(repo);
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const ctx = () => fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" },
    responses: { hc: { run: (args) => ({ code: 0, stdout: hcRunOutput(args[args.indexOf("--name") + 1]), stderr: "" }),
      ls: { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" } } } });
  return { repo, ctx };
}

test("the autopilot waits while follow-ups wait for triage; factory triage lists them", async () => {
  const { repo, ctx } = await backlogRepo("# Backlog\n\n- [ ] Dark mode\n\n## Triage\n\n- [?] a.rs – x → y (from 001-a)\n- [?] b.rs – z (from 001-a)\n");
  await main(["auto", "on"], ctx());
  const c = ctx();
  await main(["next", "--auto", "--json"], c);
  assert.equal(lastJson(c).started, false);
  assert.match(lastJson(c).reason, /2 follow-ups wait for triage/);
  const t = ctx();
  assert.equal(await main(["triage", "--json"], t), 0);
  assert.deepEqual(lastJson(t).items, ["a.rs – x → y (from 001-a)", "b.rs – z (from 001-a)"]);
});

test("next never takes a line below ## Triage", async () => {
  const { repo, ctx } = await backlogRepo("# Backlog\n\n## Triage\n\n- [ ] stray (from 001-a)\n");
  const c = ctx();
  assert.equal(await main(["next"], c), 3);
  assert.equal(read(join(repo, "factory/backlog.md")), "# Backlog\n\n## Triage\n\n- [ ] stray (from 001-a)\n");
});

test("a job id comes from the title before ' – '", async () => {
  const { ctx } = await backlogRepo("# Backlog\n\n- [ ] Typed mock state – e2e/tauri-mock.ts:58 has any casts (from 008-x)\n");
  const c = ctx();
  await main(["next", "--json"], c);
  assert.equal(lastJson(c).id, "001-typed-mock-state");
});

// --- task dependencies from git ---

test("a dependency counts as merged only when git agrees with lead.json", async () => {
  const s = await startedJob();
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  commit(s.taskWt("t1-contract"), { "src/types.ts": "contract\n" });
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ tasks: { "t1-contract": "merged" } }) });
  const c = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t2-api"], c), 3);
  assert.match(c.errors.join(""), /t1-contract.*not in factory\/001-export/);
  await main(["task", "merge", "001-export", "t1-contract"], s.ctx());
  assert.equal(await main(["task", "start", "001-export", "t2-api"], s.ctx()), 0);
});

// --- docs ---

test("templates: lanes for reviewers, lessons for the lead, triage for the manager", () => {
  const t = (/** @type {string} */ p) => read(new URL(`../templates/${p}`, import.meta.url).pathname);
  for (const r of ["code-reviewer", "security-reviewer", "architect"]) assert.match(t(`claude/agents/factory-${r}.md`), /## Lanes/);
  assert.match(t("claude/agents/factory-lead.md"), /JOB\/lessons\.md/);
  assert.match(t("claude/agents/factory-lead.md"), /lanes/);
  for (const a of ["lead", "architect", "developer"]) assert.match(t(`claude/agents/factory-${a}.md`), /factory\/lessons\.md/);
  assert.match(t("claude/skills/factory/SKILL.md"), /factory triage/);
  assert.match(t("factory/README.md"), /lessons\.md/);
});

test("status counts the follow-ups that wait for triage", async () => {
  const { ctx } = await backlogRepo("# Backlog\n\n## Triage\n\n- [?] a (from 001-a)\n");
  const c = ctx();
  await main(["status", "--json"], c);
  assert.equal(lastJson(c).triage, 1);
  const t = ctx();
  await main(["status"], t);
  assert.match(t.output.join("\n"), /1 follow-up waits for triage/);
});

test("a lock left over from a crash is taken over; a fresh one is waited for", async () => {
  const { mkdirSync, utimesSync, existsSync } = await import("node:fs");
  const { updateBoard } = await import("../src/board.js");
  const repo = await makeRepo("r", { "factory/project.json": "{}" });
  const lock = join(repo, "factory/board.json.lock");
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), "crashed");
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  await updateBoard(repo, (b) => { b.queue = ["a"]; });
  assert.ok(!existsSync(lock));
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), "alive");
  const t0 = Date.now();
  setTimeout(() => { rmSync(lock, { recursive: true }); }, 200);
  await updateBoard(repo, (b) => { b.queue = ["b"]; });
  assert.ok(Date.now() - t0 >= 150);
  assert.deepEqual(JSON.parse(read(join(repo, "factory/board.json"))).queue, ["b"]);
});

test("an origin the writer already added is not added twice (follow-ups, lessons)", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "review-plan.md": "VERDICT: SKIPPED\n\n## Follow-ups\n- a.ts – x → y (review-plan)\n" });
  await main(["followups", "001-export"], s.ctx());
  assert.equal(read(join(s.jobDir, "follow-ups.md")), "- a.ts – x → y (review-plan)\n");
  const { addLessons } = await import("../src/commands/merge.js");
  assert.match(addLessons(null, ["Biome needs X (001-export)"], "001-export"), /^- Biome needs X \(001-export\)$/m);
});

test("cleanup after the merge marks lead.json merged and keeps its other fields", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "merging", size: "S", type: "feature", tasks: { "t1-contract": "merged" } }) });
  const b = s.board();
  b.jobs[0].stage = "merged";
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  assert.equal(await main(["cleanup", "001-export"], s.ctx()), 0);
  const lead = JSON.parse(read(join(s.jobDir, "status/lead.json")));
  assert.deepEqual([lead.stage, lead.state, lead.size, lead.type, lead.tasks], ["merged", "done", "S", "feature", { "t1-contract": "merged" }]);
});
