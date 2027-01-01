// The budget of a task's check, all the way through the commands: what it leaves to the job's check, that the job's check runs it and factory
// gate waits for it, and which tasks a red job check names (src/task-budget.js, src/task-changes.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { mergedTask } from "../src/task-changes.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { lastJson, startedJob } from "./helpers/job-setup.js";
import { E2E, installUi, setUi, UI_FILES, uiRan } from "./helpers/ui-specs.js";

const plan = (/** @type {string[]} */ ...lines) => `## Tasks\n${lines.map((l) => `- ${l}`).join("\n")}\n`;
const PLAN = plan("t1-a | app | after: - | src/a.ts", "t2-b | app | after: - | src/b.ts, lib/b.ts", "t3-c | lib | after: - | lib/c.ts");
/** Red as long as a file says so: the command stays the same, so its usual time does too. */
const APP = "test ! -f src/broken", LIB = "test ! -f lib/broken";
const CONFIG = { version: 1, components: { app: { paths: ["src/**"], test: APP }, lib: { paths: ["lib/**"], test: LIB } } };

/** Job 001 whose steps have usual times from an older job: the app's tests 14 min, the lib's 30 s.
 *  @param {{config?: any, plan?: string, files?: Record<string, string>, times?: object[], start?: string[]}} [opts] `start`: tasks to start */
async function budgetJob({ config = CONFIG, plan: tasks = PLAN, files = {}, times = [], start = ["t1-a"] } = {}) {
  const s = await startedJob({ plan: tasks, config, files: { "lib/x.ts": "x\n", ...files } });
  // Nine runs: those of the test itself take no time, and the median has to stay that of the slow ones.
  for (let n = 1; n <= 9; n++) writeFiles(s.repo, { [`factory/jobs/000-old/check-${n}.json`]: JSON.stringify({ steps: [{ component: "app", kind: "test", command: APP, code: 0, seconds: 840 },
    { component: "lib", kind: "test", command: LIB, code: 0, seconds: 30 }, ...times] }) });
  const j = { ...s,
    /** @param {...string} args */
    async run(...args) {
      const c = s.ctx(), code = await main([...args, "--json"], c);
      return { code, json: lastJson(c), errors: c.errors };
    },
    /** A check: what ran, what it left. @param {string|null} task @param {...string} args */
    async check(task, ...args) {
      const c = s.ctx(), code = await main(["check", "001-export", ...(task ? ["--task", task] : []), ...args], c);
      const text = c.output.join("\n"), log = /^log: (.*)\.log$/m.exec(text)?.[1];
      const json = log ? JSON.parse(readFileSync(`${log}.json`, "utf8")) : {};
      const names = (/** @type {any[]} */ steps) => steps.map((st) => `${st.component} ${st.kind}`);
      return { code, text, json, errors: c.errors, ran: names((json.steps ?? []).filter((/** @type {any} */ st) => !st.reused)),
        reused: names((json.steps ?? []).filter((/** @type {any} */ st) => st.reused)), later: json.later && names(json.later) };
    },
    /** Starts a task and commits these files in it. @param {string} task @param {Record<string, string>} changes */
    async start(task, changes) {
      if (!existsSync(s.taskWt(task))) {
        const r = await j.run("task", "start", "001-export", task);
        assert.equal(r.code, 0, r.json.error);
      }
      commit(s.taskWt(task), changes);
    },
    /** @param {string} task */
    async merge(task) {
      const r = await j.run("task", "merge", "001-export", task);
      assert.equal(r.code, 0, r.json.error);
    },
  };
  for (const task of start) await j.start(task, { [`src/${task.at(-1)}.ts`]: `${task}\n` });
  return j;
}

test("budget AC12 a task's check leaves the long step to the job's check, says so and is green; the job's check runs it", async () => {
  const s = await budgetJob({ start: [] });
  await s.start("t2-b", { "src/b.ts": "b\n", "lib/b.ts": "b\n" });
  const r = await s.check("t2-b");
  assert.equal(r.code, 0, r.text);
  assert.deepEqual([r.ran, r.later], [["lib test"], ["app test"]]);
  assert.deepEqual(r.json.later, [{ component: "app", kind: "test", command: APP, usual: 840 }]);
  assert.match(r.text, /^ {2}left for the job's check: app test \(usually 14 min\)$/m);
  await s.merge("t2-b");
  const gate = await s.run("gate", "001-export");
  assert.notEqual(gate.code, 0);
  assert.match(JSON.stringify(gate.json), /no check at HEAD yet: factory check 001-export/);
  const job = await s.check(null);
  assert.equal(job.code, 0, job.text);
  assert.ok(job.ran.includes("app test"));
  assert.equal(job.later, undefined);
});

test("budget the only step is left out: green, and the text says why nothing ran", async () => {
  const s = await budgetJob();
  const r = await s.check("t1-a");
  assert.equal(r.code, 0);
  assert.deepEqual([r.ran, r.later], [[], ["app test"]]);
  assert.match(r.text, /left for the job's check: app test/);
  assert.doesNotMatch(r.text, /only ignored files changed/);
});

test("budget AC13 nothing is left out with --all, with --full, for a step that was green on this code, and with a budget of 0", async () => {
  const s = await budgetJob();
  const all = await s.check("t1-a", "--all");
  assert.deepEqual([all.ran, all.later], [["app test"], undefined]);
  const again = await s.check("t1-a");
  assert.deepEqual([again.reused, again.later], [["app test"], undefined]);
  commit(s.taskWt("t1-a"), { "src/a.ts": "a2\n" });
  const full = await s.check("t1-a", "--full");
  assert.deepEqual([full.ran, full.later], [["app test", "lib test"], undefined]);
  commit(s.taskWt("t1-a"), { "src/a.ts": "a3\n" });
  // The main checkout's setting counts, at once and for running jobs too; that of a branch does not.
  commit(s.taskWt("t1-a"), { "factory/project.json": JSON.stringify({ ...CONFIG, taskBudget: 0 }) });
  assert.deepEqual((await s.check("t1-a")).later, ["app test"]);
  writeFileSync(join(s.repo, "factory/project.json"), JSON.stringify({ ...CONFIG, taskBudget: 0 }));
  assert.equal((await s.check("t1-a")).later, undefined);
  const c = await s.run("check", "001-export", "--all");
  assert.equal(c.code, 2);
});

test("budget AC13 nothing is left out for a job with one task, a small job, and a plan nobody can read", async () => {
  const one = await budgetJob({ plan: plan("t1-a | app | after: - | src/a.ts") });
  assert.deepEqual((await one.check("t1-a")).ran, ["app test"]);
  const broken = await budgetJob();
  writeFiles(broken.jobDir, { "plan.md": `${PLAN}- t4-d | app | after: - | src/d.ts | by: nobody\n` });
  assert.deepEqual((await broken.check("t1-a")).ran, ["app test"]);
  const small = await budgetJob({ start: [] });
  writeFiles(small.jobDir, { "status/lead.json": JSON.stringify({ size: "S", type: "bugfix" }) });
  commit(small.jobWt, { "src/a.ts": "a\n" });
  assert.deepEqual((await small.check("t1-a")).ran, ["app test"]);
});

test("budget inTask of the main checkout: always runs the long step, never leaves the quick one", async () => {
  const s = await budgetJob({ start: [], config: { ...CONFIG, components: { app: { ...CONFIG.components.app, inTask: { test: "always" } }, lib: { ...CONFIG.components.lib, inTask: { test: "never" } } } } });
  await s.start("t2-b", { "src/b.ts": "b\n", "lib/b.ts": "b\n" });
  const r = await s.check("t2-b");
  assert.deepEqual([r.ran, r.later], [["app test"], ["lib test"]]);
  assert.match(r.text, /left for the job's check: lib test \(usually 30 s, inTask: never\)$/m);
});

test("budget a step the job's check found red is not left out while a task repairs it, and the job's check takes over its green run", async () => {
  const s = await budgetJob({ start: [] });
  await s.start("t1-a", { "src/a.ts": "a\n", "src/broken": "x\n" });
  assert.equal((await s.check("t1-a")).code, 0, "left for later: the fault does not show here");
  await s.merge("t1-a");
  const red = await s.check(null);
  assert.equal(red.code, 1);
  git(s.taskWt("t1-a"), "rm", "-q", "src/broken");
  git(s.taskWt("t1-a"), "commit", "-qm", "repair");
  const repaired = await s.check("t1-a");
  assert.deepEqual([repaired.code, repaired.ran, repaired.later], [0, ["app test"], undefined]);
  await s.merge("t1-a");
  const job = await s.check(null);
  assert.deepEqual([job.code, job.reused], [0, ["app test"]]);
  // Green in the job's check: the next task check leaves it out again.
  commit(s.taskWt("t1-a"), { "src/a.ts": "a9\n" });
  assert.deepEqual((await s.check("t1-a")).later, ["app test"]);
});

test("budget AC14 a red step of the job's check names the tasks that changed its component, and no others", async () => {
  const s = await budgetJob({ start: [] });
  await s.start("t1-a", { "src/a.ts": "a\n" });
  await s.start("t2-b", { "src/b.ts": "b\n", "src/broken": "x\n" });
  await s.start("t3-c", { "lib/c.ts": "c\n" });
  for (const t of ["t1-a", "t3-c", "t2-b"]) await s.merge(t);
  await s.start("t1-a", { "src/a.ts": "a2\n" });
  await s.merge("t1-a");
  // Neither main nor another job's task is a task of this job.
  commit(s.repo, { "src/main.ts": "m\n" });
  git(s.jobWt, "merge", "-q", "--no-ff", "-m", "Merge main into factory/001-export", "main");
  git(s.jobWt, "checkout", "-qb", "other");
  commit(s.jobWt, { "src/o.ts": "o\n" });
  git(s.jobWt, "checkout", "-q", "-");
  git(s.jobWt, "merge", "-q", "--no-ff", "-m", "Merge t9-x (factory job 002-other)", "other");
  const r = await s.check(null);
  assert.equal(r.code, 1);
  assert.match(r.text, /^ {2}app test is red; its files were changed by t1-a, t2-b$/m);
  assert.deepEqual(r.json.steps.map((/** @type {any} */ st) => [st.component, st.tasks]), [["app", ["t1-a", "t2-b"]], ["lib", undefined]]);
  // Its name says no more than a task's id may: anybody can write a commit's subject, and the lead acts on this line.
  assert.equal(mergedTask("Merge t2-b (factory job 001-export)", "001-export"), "t2-b");
  for (const odd of ["t2-b\u001b[2K\rcheck-1: green", `t2-${"b".repeat(5000)}`, "main", ""]) assert.equal(mergedTask(`Merge ${odd} (factory job 001-export)`, "001-export"), null);
  // A task's own check names nobody.
  const own = await s.check("t2-b", "--all");
  assert.equal(own.code, 1);
  assert.doesNotMatch(own.text, /were changed by/);
});

test("budget AC14 a task that moved a file away from the component is named too", async () => {
  const s = await budgetJob({ start: [], files: { "lib/big.ts": "one\ntwo\nthree\n" }, plan: plan("t1-a | app | after: - | src/**, lib/big.ts", "t2-b | lib | after: - | lib/b.ts") });
  await s.start("t1-a", { "lib/broken": "x\n" });
  git(s.taskWt("t1-a"), "reset", "-q", "--hard", "HEAD^");
  git(s.taskWt("t1-a"), "mv", "lib/big.ts", "src/big.ts");
  git(s.taskWt("t1-a"), "commit", "-qm", "move");
  await s.start("t2-b", { "lib/b.ts": "b\n" });
  for (const t of ["t1-a", "t2-b"]) await s.merge(t);
  commit(s.jobWt, { "lib/broken": "x\n" });
  assert.match((await s.check(null)).text, /^ {2}lib test is red; its files were changed by t1-a, t2-b$/m);
});

test("budget a step that was red in this task's own newest check is not left out by checking again without --all", async () => {
  const s = await budgetJob({ start: [] });
  await s.start("t1-a", { "src/broken": "x\n" });
  assert.equal((await s.check("t1-a", "--all")).code, 1);
  const again = await s.check("t1-a");
  assert.deepEqual([again.code, again.ran, again.later], [1, ["app test"], undefined]);
});

test("budget inTask never also holds for a step the job's check found red; a component only the branch has does no harm", async () => {
  const s = await budgetJob({ start: [], config: { ...CONFIG, components: { ...CONFIG.components, app: { ...CONFIG.components.app, inTask: { test: "never" } } } } });
  await s.start("t1-a", { "src/broken": "x\n" });
  await s.merge("t1-a");
  assert.equal((await s.check(null)).code, 1);
  commit(s.taskWt("t1-a"), { "src/a.ts": "a\n" });
  assert.deepEqual((await s.check("t1-a")).later, ["app test"]);
  const odd = await budgetJob({ start: [], times: [{ component: "constructor", kind: "test", command: "true", code: 0, seconds: 900 }] });
  await odd.start("t1-a", { "new/a.ts": "a\n", "factory/project.json": JSON.stringify({ ...CONFIG, components: { ...CONFIG.components, constructor: { paths: ["new/**"], test: "true" } } }) });
  const r = await odd.check("t1-a");
  assert.equal(r.code, 0, r.errors.join("\n"));
  assert.ok(r.later.includes("constructor test"));
});

/** A job whose UI step takes 30 min; its own check has run, so there is a map. @param {string} [line] the files of t1-a
 *  @param {string} [other] the component t2-b builds: with "ui" the UI step of t1-a waits for it */
async function uiJob(line = "ui/src/a.ts, ui/e2e/a.spec.ts", other = "core") {
  const s = await budgetJob({ start: [], files: UI_FILES, plan: plan(`t1-a | ui | after: - | ${line}`, `t2-b | ${other} | after: - | ui/src/b.ts`),
    config: { version: 1, components: { ui: { paths: ["ui/**"], e2e: E2E }, core: { paths: ["core/**"], test: "true" } } }, times: [{ component: "ui", kind: "e2e", command: E2E, code: 0, seconds: 1800 }] });
  installUi(s.jobWt);
  assert.equal((await s.check(null)).code, 0);
  await s.start("t1-a", { "ui/src/app.ts": "a2\n", "ui/e2e/a.spec.ts": `${UI_FILES["ui/e2e/a.spec.ts"]}// more\n` });
  installUi(s.taskWt("t1-a"));
  return s;
}

test("budget AC19 with staging a small job's task and the only task of a job have one too", async () => {
  const config = { ...CONFIG, critical: [], mainBranch: "staging", releaseBranch: "main" };
  const one = await budgetJob({ config, plan: plan("t1-a | app | after: - | src/a.ts"), files: { "factory/.gitignore": "jobs/\nboard.json\nlog/\n*.lock\n" } });
  assert.deepEqual((await one.check("t1-a")).later, ["app test"]);
  const small = await budgetJob({ config, start: [] });
  writeFiles(small.jobDir, { "status/lead.json": JSON.stringify({ size: "S", type: "bugfix" }) });
  commit(small.jobWt, { "src/a.ts": "a\n" });
  assert.deepEqual((await small.check("t1-a")).later, ["app test"]);
  const job = await small.check(null);
  assert.deepEqual([job.ran, job.later], [["app test"], undefined], "what the job owns runs in its own check");
});

test("budget a smaller choice of UI tests that is red stays small while the task repairs it", async () => {
  const s = await uiJob(), wt = s.taskWt("t1-a");
  setUi(wt, "red", "a1");
  assert.equal((await s.check("t1-a")).code, 1);
  uiRan(wt);
  setUi(wt, "red");
  commit(wt, { "ui/src/a.ts": "repaired\n" });
  const r = await s.check("t1-a");
  assert.deepEqual([r.code, r.later], [0, ["ui e2e"]]);
  assert.deepEqual(uiRan(wt).map((run) => run.tests), [["a1", "a2"]]);
});

test("budget nothing is called left out when Playwright found none of the smaller choice and all specs ran", async () => {
  const s = await uiJob(), wt = s.taskWt("t1-a");
  // One test is left out as red since another task: the run without the list still has that mark.
  writeFiles(s.jobDir, { "red-tests.json": JSON.stringify({ ui: [{ id: "b.spec.ts:b1", spec: "ui/e2e/b.spec.ts", project: "", title: ["b1"], since: "t2-b" }] }),
    "status/lead.json": JSON.stringify({ tasks: { "t2-b": "merged" } }) });
  setUi(wt, "mode", "nothing");
  const r = await s.check("t1-a");
  assert.match(r.text, /all specs \(Playwright found none of the chosen ones\)/);
  assert.doesNotMatch(r.text, /left for the job's check/);
  assert.equal(r.later, undefined);
});

test("budget a UI step that does not fit runs the specs the task changed; the same check again reuses them", async () => {
  const s = await uiJob();
  const r = await s.check("t1-a");
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(uiRan(s.taskWt("t1-a")), [{ args: ["test", "--test-list"], tests: ["a1", "a2"] }]);
  assert.deepEqual(r.json.later, [{ component: "ui", kind: "e2e", command: E2E, usual: 1800, ran: { specs: 1, of: 3 } }]);
  assert.match(r.text, /left for the job's check: ui e2e \(usually 30 min\), but for 1 of 3 specs$/m);
  assert.match(r.text, /ui e2e: 1 of 3 specs \(over the budget/);
  const again = await s.check("t1-a");
  assert.deepEqual([again.reused, again.later], [["ui e2e"], ["ui e2e"]]);
  // No spec changed or named: the whole step is left.
  await s.start("t2-b", { "ui/src/app.ts": "b2\n" });
  installUi(s.taskWt("t2-b"));
  const none = await s.check("t2-b");
  assert.deepEqual([none.ran, none.later], [[], ["ui e2e"]]);
});

const UI = { paths: ["ui/**"], test: "true", e2e: "test ! -f ui/broken" };
/** Two tasks build the UI, one the core; the UI step is quick. @param {{ui?: object, lines?: string[], config?: object}} [opts] */
async function halfBuilt({ ui = {}, lines = [], config = {} } = {}) {
  const s = await budgetJob({ start: [], plan: plan("t1-list | ui | after: - | ui/list.ts", "t2-detail | ui | after: - | ui/detail.ts", "t3-core | core | after: - | core/a.ts", ...lines),
    config: { version: 1, ...config, components: { ui: { ...UI, ...ui }, core: { paths: ["core/**"], test: "true" } } } });
  await s.start("t1-list", { "ui/list.ts": "1\n" });
  return s;
}
/** @param {Awaited<ReturnType<typeof halfBuilt>>} s @param {Record<string, string>} tasks */
const setTasks = (s, tasks) => writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ tasks }) });

test("waits AC2, AC4 the UI step waits while another task builds the same part, and runs in the check of the last one", async () => {
  const s = await halfBuilt(), r = await s.check("t1-list");
  assert.equal(r.code, 0, r.text);
  assert.deepEqual([r.ran, r.later], [["ui test"], ["ui e2e"]]);
  assert.deepEqual(r.json.later, [{ component: "ui", kind: "e2e", command: UI.e2e, usual: null, waits: ["t2-detail"] }]);
  assert.match(r.text, /^ {2}left for the job's check: ui e2e \(t2-detail still builds it\)$/m);
  await s.merge("t1-list");
  // t3-core is still open: it builds another part.
  await s.start("t2-detail", { "ui/detail.ts": "2\n" });
  const last = await s.check("t2-detail");
  assert.deepEqual([last.ran, last.later], [["ui test", "ui e2e"], undefined]);
});

test("waits AC2 the text names every task that still builds the part", async () => {
  const s = await halfBuilt({ lines: ["t4-more | ui | after: - | ui/more.ts"] });
  assert.match((await s.check("t1-list")).text, /ui e2e \(t2-detail and t4-more still build it\)$/m);
});

test("waits AC3 red in this task's own check it still waits; red in the job's check it runs, because that saw the part finished", async () => {
  const s = await halfBuilt();
  commit(s.taskWt("t1-list"), { "ui/broken": "x" });
  assert.equal((await s.check("t1-list", "--all")).code, 1);
  const r = await s.check("t1-list");
  assert.deepEqual([r.code, r.later], [0, ["ui e2e"]]);
  await s.merge("t1-list");
  assert.equal((await s.check(null)).code, 1);
  setTasks(s, { "t1-list": "working" });
  assert.deepEqual([(await s.check("t1-list")).code, (await s.check("t1-list")).later], [1, undefined]);
});

test("waits AC3 what the runner found red runs, also while another task builds the part", async () => {
  const s = await halfBuilt();
  writeFiles(s.jobDir, { "check-runner-1.json": JSON.stringify({ ok: false, steps: [{ component: "ui", kind: "e2e", command: UI.e2e, code: 1, seconds: 1 }] }) });
  const r = await s.check("t1-list");
  assert.deepEqual([r.ran, r.later], [["ui test", "ui e2e"], undefined]);
});

test("waits AC6 the task in the job worktree of a grown job waits for nobody", async () => {
  const s = await halfBuilt(), board = s.board();
  board.jobs[0].inJobWorktree = ["t1-list"];
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(board) });
  commit(s.jobWt, { "ui/list.ts": "1\n" });
  const r = await s.check("t1-list");
  assert.deepEqual([r.ran, r.later], [["ui test", "ui e2e"], undefined]);
});

test("waits AC4 an open task of the test-writer holds no developer's check up", async () => {
  const s = await halfBuilt({ lines: ["t4-accept | ui | after: - | ui/accept.ts | by: test-writer"] });
  setTasks(s, { "t1-list": "working", "t2-detail": "merged" });
  assert.equal((await s.check("t1-list")).later, undefined);
});

test("waits AC5 with the recorder a step that waits runs the specs the task changed and no others", async () => {
  const s = await uiJob("ui/src/a.ts, ui/e2e/*.spec.ts", "ui"), r = await s.check("t1-a");
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(uiRan(s.taskWt("t1-a")).map((run) => run.tests), [["a1", "a2"]]);
  assert.match(r.text, /left for the job's check: ui e2e \(t2-b still builds it, usually 30 min\), but for 1 of 3 specs$/m);
  assert.match(r.text, /ui e2e: 1 of 3 specs \(others still build it: only specs this task changed\)/);
});

test("waits AC6 nothing waits with --all, inTask always, a budget of 0, or a lead.json or plan.md nobody can read", async () => {
  const s = await halfBuilt();
  assert.equal((await s.check("t1-list", "--all")).later, undefined);
  commit(s.taskWt("t1-list"), { "ui/list.ts": "again\n" });
  writeFiles(s.jobDir, { "status/lead.json": "{ broken" });
  assert.equal((await s.check("t1-list")).later, undefined);
  for (const opts of [{ ui: { inTask: { e2e: "always" } } }, { config: { taskBudget: 0 } }]) assert.equal((await (await halfBuilt(opts)).check("t1-list")).later, undefined);
  const odd = await halfBuilt();
  writeFiles(odd.jobDir, { "plan.md": "- t1-list | ui | after: - | ui/list.ts | by: nobody\n- t2-detail | ui | after: - | ui/detail.ts\n" });
  assert.equal((await odd.check("t1-list")).later, undefined);
});

test("waits AC8 the job's own check runs what waited, and the gate waits for that check", async () => {
  const s = await halfBuilt();
  await s.check("t1-list");
  await s.merge("t1-list");
  assert.match(JSON.stringify((await s.run("gate", "001-export")).json), /no check at HEAD yet/);
  const job = await s.check(null);
  assert.ok(job.ran.includes("ui e2e"));
  assert.equal(job.later, undefined);
});
