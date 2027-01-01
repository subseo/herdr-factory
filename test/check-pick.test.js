// A task's check runs only the UI tests its changes can concern and leaves out what is red since another task; the job's own check and
// --full run everything (src/ui-run.js), all the way through the commands.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { lastJson, startedJob } from "./helpers/job-setup.js";
import { callsFile, E2E, installUi, setUi, specFile, UI_FILES, uiRan } from "./helpers/ui-specs.js";

const PLAN = `## Tasks\n${["t1-a | ui | after: - | ui/src/a.ts, ui/src/new.ts", "t2-b | ui | after: - | ui/src/b.ts, ui/src/app.ts, ui/src/unused.ts", "t3-c | ui | after: - | ui/src/c.ts, ui/e2e/a.spec.ts"].map((l) => `- ${l}\n`).join("")}`;
const ALL = ["a1", "a2", "b1", "c1", "c2"], TRACE = ["--trace", "retain-on-failure"], LIST = "--test-list", SKIP = "--test-list-invert";

/** A job of three UI tasks; its own check has run once, so there is a map. `always`: these tests are about the choice, not about waiting for the other tasks. @param {{ui?: object, files?: Record<string, string>, map?: boolean, more?: object}} [opts] */
async function uiJob({ ui = {}, files = {}, map = true, more = {} } = {}) {
  const s = await startedJob({ plan: PLAN, files: { ...UI_FILES, ...files },
    config: { version: 1, components: { ui: { paths: ["ui/**"], e2e: E2E, inTask: { e2e: "always" }, ...ui }, core: { paths: ["src/**"] } }, ...more } });
  const j = { ...s,
    /** @param {...string} args */
    async run(...args) {
      const c = s.ctx(), code = await main([...args, "--json"], c);
      return { code, json: lastJson(c), errors: c.errors };
    },
    /** The check and what ran in it. @param {string|null} task @param {...string} args */
    async check(task, ...args) {
      const dir = task ? s.taskWt(task) : s.jobWt;
      installUi(dir);
      const r = await j.run("check", "001-export", ...(task ? ["--task", task] : []), ...args);
      return { ...r, ran: uiRan(dir), step: (r.json.steps ?? []).find((/** @type {any} */ st) => st.kind === "e2e") };
    },
    /** The text of a check. @param {string} task */
    async text(task) {
      const c = s.ctx();
      installUi(s.taskWt(task));
      const code = await main(["check", "001-export", "--task", task], c);
      return { code, text: c.output.join("\n"), ran: uiRan(s.taskWt(task)) };
    },
    /** Starts a task and commits these files in it. @param {string} task @param {Record<string, string>} changes */
    async start(task, changes) {
      const r = await j.run("task", "start", "001-export", task);
      assert.equal(r.code, 0, r.json.error);
      commit(s.taskWt(task), changes);
    },
    /** The red tests in JOB: title and since when. @returns {string[][]} */
    red: () => existsSync(join(s.jobDir, "red-tests.json"))
      ? JSON.parse(readFileSync(join(s.jobDir, "red-tests.json"), "utf8")).ui.map((/** @type {any} */ t) => [t.title.join(" "), t.since]) : [],
    /** The recordings in JOB. */
    kept: () => readdirSync(s.jobDir).filter((f) => f.startsWith("ui-tests-")).sort(),
  };
  if (map) {
    const first = await j.check(null);
    assert.equal(first.code, 0, JSON.stringify(first.json));
    assert.deepEqual(first.ran, [{ args: ["test"], tests: ALL }]);
  }
  return j;
}
/** A red test put on JOB's list as a task merge leaves it. @param {any} s @param {string} title @param {string} since */
const putRed = (s, title, since) => {
  const file = join(s.jobDir, "red-tests.json"), old = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).ui : [], spec = `${title[0]}.spec.ts`;
  writeFileSync(file, JSON.stringify({ ui: [...old, { id: `${spec}:${title}`, spec: `ui/e2e/${spec}`, project: "", title: [title], since }] }));
  if (!since.startsWith("t")) return;
  // Only what a task left red that is in the job branch is left out.
  const lead = join(s.jobDir, "status/lead.json"), status = existsSync(lead) ? JSON.parse(readFileSync(lead, "utf8")) : {};
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ ...status, tasks: { ...status.tasks, [since]: "merged" } }) });
};

test("pick AC8 a task's check runs only the specs its changes concern, and says so; --full and the job's check run them all", async () => {
  const s = await uiJob();
  assert.deepEqual(s.kept(), ["ui-tests-check-1-ui.json"]);
  await s.start("t1-a", { "ui/src/a.ts": "a2\n", "ui/src/new.ts": "n\n" });
  const r = await s.check("t1-a");
  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.deepEqual(r.ran, [{ args: ["test", LIST], tests: ["a1", "a2"] }]);
  assert.deepEqual(r.step.picked, { specs: 1, of: 3, why: "2 changed files" });
  assert.equal(r.step.command, E2E);
  assert.deepEqual((await s.check("t1-a", "--full")).ran, [{ args: ["test"], tests: ALL }]);
  commit(s.taskWt("t1-a"), { "ui/src/a.ts": "a3\n" });
  const { text } = await s.text("t1-a");
  assert.match(text, /^ {2}ui e2e: 1 of 3 specs \(2 changed files\)$/m);
  assert.deepEqual(readdirSync(s.jobDir).filter((f) => f.startsWith("ui-check-")), [], "nothing of a run stays");
  assert.equal((await s.run("task", "merge", "001-export", "t1-a")).code, 0);
  assert.deepEqual((await s.check(null)).ran, [{ args: ["test"], tests: ALL }]);
});

test("pick AC8 a file nobody knows means the whole suite, with the reason", async () => {
  const s = await uiJob();
  await s.start("t2-b", { "ui/src/unused.ts": "u2\n" });
  const r = await s.text("t2-b");
  assert.deepEqual([r.code, r.ran], [0, [{ args: ["test"], tests: ALL }]]);
  assert.match(r.text, /^ {2}ui e2e: all 3 specs \(ui\/src\/unused\.ts is not in the map\)$/m);
  assert.equal(JSON.parse(readFileSync(join(s.jobDir, "check-t2-b-1.json"), "utf8")).steps[0].picked, undefined);
});

test("pick AC9 a picked green step is reused only for the same choice of the same task; a whole one also for a picked check", async () => {
  const s = await uiJob();
  await s.start("t1-a", { "ui/src/a.ts": "a2\n" });
  assert.equal((await s.check("t1-a")).ran.length, 1);
  const again = await s.check("t1-a");
  assert.deepEqual([again.ran, again.step.reused, again.step.picked.specs], [[], "check-t1-a-1", 1]);
  // Now b1 is red since another task, and a1 is one of its own: another choice.
  putRed(s, "a1", "t2-b");
  assert.deepEqual((await s.check("t1-a")).ran.map((r) => r.tests), [["a2"]]);
  writeFileSync(join(s.jobDir, "red-tests.json"), "{}");
  assert.equal((await s.run("task", "merge", "001-export", "t1-a")).code, 0);
  const whole = await s.check(null);
  assert.deepEqual([whole.ran.map((r) => r.tests), whole.step.reused], [[ALL], undefined], "the job's check never goes by it");
  // The same code as the job branch: what the job's check ran whole counts for a task that would pick.
  await s.start("t3-c", { "ui/src/c.ts": "c2\n" });
  assert.equal((await s.check("t3-c", "--full")).ran.length, 1);
  const from = await s.check("t3-c");
  assert.deepEqual([from.ran, from.step.reused, from.step.picked, from.step.cut], [[], "check-t3-c-1", undefined, undefined]);
});

test("pick AC10 AC11 what is red since another task is left out, with a line; a new red one makes the check red; the job's check runs all and renews the list", async () => {
  const s = await uiJob();
  putRed(s, "b1", "t1-a");
  putRed(s, "c1", "t3-c");
  await s.start("t2-b", { "ui/src/app.ts": "app2\n" });
  installUi(s.taskWt("t2-b"));
  setUi(s.taskWt("t2-b"), "red", "b1", "c1");
  const r = await s.text("t2-b");
  assert.deepEqual([r.code, r.ran], [0, [{ args: ["test", SKIP], tests: ["a1", "a2", "c2"] }]]);
  assert.match(r.text, /^ {2}ui e2e: all 3 specs \(the changes concern 5 of 5 tests\), 2 tests left out\n {2}left out: 2 tests red since t1-a, t3-c \(factory\/jobs\/001-export\/red-tests\.json\)$/m);
  assert.deepEqual(JSON.parse(readFileSync(join(s.jobDir, "check-t2-b-1.json"), "utf8")).steps[0].leftOut,
    [{ test: "[] › b.spec.ts › b1", since: "t1-a" }, { test: "[] › c.spec.ts › c1", since: "t3-c" }]);
  commit(s.taskWt("t2-b"), { "ui/src/app.ts": "app3\n" });
  setUi(s.taskWt("t2-b"), "red", "b1", "c1", "a1");
  const own = await s.check("t2-b");
  assert.equal(own.code, 1);
  assert.deepEqual(own.ran, [{ args: ["test", SKIP], tests: ["a1", "a2", "c2"] }, { args: ["test", SKIP, "--last-failed", ...TRACE], tests: ["a1"] }]);
  assert.deepEqual(s.red(), [["b1", "t1-a"], ["c1", "t3-c"]], "a task's check never changes the list");
  assert.equal((await s.check("t2-b", "--full")).code, 1);
  assert.deepEqual(s.red(), [["b1", "t1-a"], ["c1", "t3-c"]], "also not when it ran everything");
  // The job's own check: everything, and its result is the list.
  commit(s.jobWt, { "ui/src/app.ts": "job\n" });
  setUi(s.jobWt, "red", "c1", "c2");
  const job = await s.check(null);
  assert.deepEqual([job.code, job.ran[0]], [1, { args: ["test"], tests: ALL }]);
  assert.deepEqual(s.red(), [["c1", "t3-c"], ["c2", "check-2"]]);
  // What only the job's check found is left out for nobody.
  commit(s.taskWt("t2-b"), { "ui/src/app.ts": "app4\n" });
  assert.deepEqual((await s.check("t2-b")).step.leftOut.map((/** @type {any} */ t) => t.since), ["t3-c"]);
  setUi(s.jobWt, "red");
  commit(s.jobWt, { "ui/src/app.ts": "job2\n" });
  assert.equal((await s.check(null)).code, 0);
  assert.deepEqual(s.red(), []);
});

test("pick a second run stays inside the choice, and a flaky test is not on the list", async () => {
  const s = await uiJob();
  await s.start("t1-a", { "ui/src/a.ts": "a2\n" });
  installUi(s.taskWt("t1-a"));
  setUi(s.taskWt("t1-a"), "flaky", "a2");
  const r = await s.check("t1-a");
  assert.deepEqual([r.code, r.step.flaky], [0, { code: 1 }]);
  assert.deepEqual(r.ran, [{ args: ["test", LIST], tests: ["a1", "a2"] }, { args: ["test", LIST, "--last-failed", ...TRACE], tests: ["a2"] }]);
  // Without the first run's list the whole choice runs again, not the whole suite.
  commit(s.taskWt("t1-a"), { "ui/src/a.ts": "a3\n" });
  setUi(s.taskWt("t1-a"), "mode", "crash");
  assert.deepEqual((await s.check("t1-a")).ran.map((x) => x.args), [["test", LIST], ["test", LIST, ...TRACE]]);
  commit(s.jobWt, { "ui/src/app.ts": "job\n" });
  setUi(s.jobWt, "flaky", "b1");
  assert.equal((await s.check(null)).code, 0);
  assert.deepEqual(s.red(), []);
});

test("pick a list that finds none of the tests it should is no green step: it runs again without the list (Review Focus 1)", async () => {
  const s = await uiJob();
  await s.start("t1-a", { "ui/src/a.ts": "a2\n" });
  installUi(s.taskWt("t1-a"));
  setUi(s.taskWt("t1-a"), "mode", "nothing");
  const r = await s.check("t1-a");
  assert.deepEqual([r.code, r.ran], [0, [{ args: ["test", LIST], tests: [] }, { args: ["test", ...TRACE], tests: ALL }]]);
  assert.deepEqual([r.step.picked, r.step.cut, r.step.flaky], [undefined, undefined, undefined]);
  assert.match(readFileSync(join(s.jobDir, "check-t1-a-1.log"), "utf8"), /^# rerun: Playwright found no test of its list: without the list$/m);
  commit(s.taskWt("t1-a"), { "ui/src/a.ts": "a3\n" });
  const { text } = await s.text("t1-a");
  assert.match(text, /^ {2}ui e2e: all specs \(Playwright found none of the chosen ones\)$/m);
  assert.doesNotMatch(text, /1 of 3/);
});

test("pick npm, a folder change and a shell file in the command, in a repo and a JOB with a space (Review Focus 2)", async () => {
  const shell = { "ui/package.json": UI_FILES["ui/package.json"].replace("playwright test", "bash e2e.sh"), "ui/e2e.sh": 'set -e\nexec playwright test "$@"\n' };
  for (const opts of [{ ui: { e2e: "cd ui && npm run e2e" } }, { files: shell }]) {
    const s = await uiJob(opts);
    assert.match(s.jobDir, / /);
    putRed(s, "a1", "t2-b");
    await s.start("t1-a", { "ui/src/a.ts": "a2\n" });
    assert.deepEqual((await s.check("t1-a")).ran, [{ args: ["test", LIST, SKIP], tests: ["a2"] }]);
  }
});

test("pick a red run that does not name its red tests changes nothing in the list (Review Focus 4)", async () => {
  for (const mode of ["crash", "nolist", "kill", "hang"]) {
    const s = await uiJob();
    putRed(s, "b1", "t1-a");
    commit(s.jobWt, { "ui/src/app.ts": "job\n" });
    setUi(s.jobWt, "red", "a1");
    setUi(s.jobWt, "mode", mode);
    const c = s.ctx(), sh = c.sh;
    c.sh = (command, opts) => sh(command, mode === "hang" && opts.timeoutMs ? { ...opts, timeoutMs: 2000 } : opts);
    assert.equal(await main(["check", "001-export", "--json"], c), 1, mode);
    assert.deepEqual(s.red(), [["b1", "t1-a"]], mode);
    // It writes its lines at a test's end.
    if (mode === "hang") {
      assert.equal(lastJson(c).steps.at(-1).timedOut, true);
      continue;
    }
    const kept = JSON.parse(readFileSync(join(s.jobDir, "ui-tests-check-2-ui.json"), "utf8"));
    assert.equal(kept.red, null, mode);
    assert.ok(Object.values(kept.specs).every((/** @type {any} */ x) => !x.whole), mode);
  }
});

test("pick a second run of the project's own that writes no list: the first one's does not count for it", async () => {
  const s = await uiJob({ ui: { rerun: { e2e: "exit 1" } } });
  commit(s.jobWt, { "ui/src/app.ts": "job\n" });
  setUi(s.jobWt, "red", "a1");
  const r = await s.check(null);
  assert.deepEqual([r.code, r.ran.length, s.red()], [1, 1, []]);
});

test("pick without the recorder, or with pick off, a task's check runs the whole step as before (Review Focus 5)", async () => {
  const s = await uiJob({ map: false });
  await s.start("t1-a", { "ui/src/a.ts": "a2\n" });
  installUi(s.taskWt("t1-a"));
  setUi(s.taskWt("t1-a"), "mode", "norecorder");
  const r = await s.text("t1-a");
  assert.deepEqual([r.code, r.ran, s.kept()], [0, [{ args: ["test"], tests: ALL }], []]);
  assert.doesNotMatch(r.text, /specs|left out/);
  const off = await uiJob({ ui: { pick: { e2e: false } } });
  putRed(off, "a1", "t2-b");
  await off.start("t1-a", { "ui/src/a.ts": "a2\n" });
  assert.deepEqual((await off.check("t1-a")).ran, [{ args: ["test"], tests: ALL }]);
});

test("pick a small job goes by what changed since the job started; a new spec always runs", async () => {
  const s = await uiJob();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ size: "S" }) });
  commit(s.jobWt, { "ui/src/b.ts": "b2\n", "ui/src/extra.ts": "x\n", "ui/e2e/d.spec.ts": specFile({ d1: ["extra.ts"] }) });
  installUi(s.jobWt);
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--task", "t2-b", "--json"], c), 0, c.output.join("\n"));
  assert.deepEqual(uiRan(s.jobWt), [{ args: ["test", LIST], tests: ["b1", "d1"] }]);
  assert.deepEqual(lastJson(c).steps[0].picked, { specs: 2, of: 4, why: "3 changed files" });
});

test("pick what an earlier task added is in the map by that task's own check, once it is merged", async () => {
  const s = await uiJob();
  await s.start("t1-a", { "ui/src/new.ts": "n\n", "ui/src/a.ts": "a2\n", "ui/e2e/a.spec.ts": specFile({ a1: ["a.ts", "new.ts"], a2: ["a.ts"] }) });
  writeFiles(s.jobDir, { "plan.md": PLAN.replace("ui/src/a.ts, ui/src/new.ts", "ui/src/a.ts, ui/src/new.ts, ui/e2e/a.spec.ts").replace("ui/src/c.ts,", "ui/src/c.ts, ui/src/new.ts,") });
  assert.equal((await s.check("t1-a")).code, 0);
  assert.equal((await s.run("task", "merge", "001-export", "t1-a")).code, 0);
  await s.start("t3-c", { "ui/src/new.ts": "n2\n" });
  const r = await s.check("t3-c");
  assert.deepEqual(r.ran, [{ args: ["test", LIST], tests: ["a1", "a2"] }]);
  assert.equal(git(s.taskWt("t3-c"), "status", "--porcelain"), "", "nothing of it lies in the worktree");
});

const STAYS = /red-tests\.json stays as it is: no check of t1-a at [0-9a-f]{7} without uncommitted changes/;

test("pick AC10 task merge puts the task's last check on the list: what it left red is left out for others, what it made green is not", async () => {
  const s = await uiJob();
  await s.start("t1-a", { "ui/src/a.ts": "a2\n" });
  await s.start("t2-b", { "ui/src/app.ts": "app2\n" });
  installUi(s.taskWt("t1-a"));
  setUi(s.taskWt("t1-a"), "red", "a1");
  assert.equal((await s.check("t1-a")).code, 1);
  assert.deepEqual(s.red(), []);
  const merged = await s.run("task", "merge", "001-export", "t1-a");
  assert.equal(merged.code, 0, merged.json.error);
  assert.deepEqual(merged.json.uiTests, ["t1-a leaves 1 UI test red: a1. The checks of other tasks leave it out, the job's own check runs it"]);
  assert.deepEqual(s.red(), [["a1", "t1-a"]]);
  assert.deepEqual((await s.check("t2-b")).ran.map((r) => r.tests), [["a2", "b1", "c1", "c2"]]);
  // t3 has the spec in its line, so it runs there. Green there, it stays on the list until t3 is merged.
  await s.start("t3-c", { "ui/e2e/a.spec.ts": UI_FILES["ui/e2e/a.spec.ts"] + "\n" });
  assert.deepEqual((await s.check("t3-c")).ran.map((r) => r.tests), [["a1", "a2"]]);
  commit(s.taskWt("t2-b"), { "ui/src/app.ts": "app3\n" });
  assert.equal((await s.check("t2-b")).step.leftOut.length, 1);
  assert.deepEqual((await s.run("task", "merge", "001-export", "t3-c")).json.uiTests, undefined);
  assert.deepEqual(s.red(), []);
  commit(s.taskWt("t2-b"), { "ui/src/app.ts": "app4\n" });
  assert.deepEqual((await s.check("t2-b")).ran.map((r) => r.tests), [ALL]);
});

test("pick AC10 the check at the merged commit may have reused its UI step: that one's tests count", async () => {
  const s = await uiJob();
  putRed(s, "a1", "t2-b");
  await s.start("t1-a", { "ui/e2e/a.spec.ts": UI_FILES["ui/e2e/a.spec.ts"] + "\n" });
  writeFiles(s.jobDir, { "plan.md": PLAN.replace("ui/src/a.ts,", "ui/src/a.ts, ui/e2e/a.spec.ts, src/x.ts,") });
  assert.deepEqual((await s.check("t1-a")).ran.map((r) => r.tests), [["a1", "a2"]]);
  commit(s.taskWt("t1-a"), { "src/x.ts": "x\n" });
  const second = await s.check("t1-a");
  assert.deepEqual([second.ran, second.step.reused], [[], "check-t1-a-1"]);
  assert.equal((await s.run("task", "merge", "001-export", "t1-a")).code, 0);
  assert.deepEqual(s.red(), []);
});

test("pick AC10 no check at the merged commit: the list stays, and the merge says so when there is one", async () => {
  for (const listed of [true, false]) {
    const s = await uiJob();
    if (listed) putRed(s, "a1", "t2-b");
    await s.start("t1-a", { "ui/src/a.ts": "a2\n" });
    await s.check("t1-a");
    commit(s.taskWt("t1-a"), { "ui/src/a.ts": "a3\n" });
    const r = await s.run("task", "merge", "001-export", "t1-a");
    assert.equal(r.code, 0);
    if (listed) assert.match(r.json.uiTests[0], STAYS);
    else assert.equal(r.json.uiTests, undefined);
    assert.deepEqual(s.red(), listed ? [["a1", "t2-b"]] : []);
  }
});

const MAP = "factory/log/test-map-ui.json", OLD_MAP = "the map of the UI tests of ui stays the old one: the job's last full check has no recording of the whole step";
/** Merges the job into main; `check`: its full check's own arguments. @param {any} s */
async function mergeJob(s) {
  writeFiles(s.jobDir, { "spec.md": "spec", "decision.md": "APPROVE", "follow-ups.md": "None.\n" });
  const b = s.board();
  b.jobs[0].stage = "merge-queue";
  b.mergeQueue = ["001-export"];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  const r = await s.run("merge", "001-export", "--keep");
  assert.equal(r.code, 0, r.json.error);
  return r.json;
}
const HIDDEN = { "factory/.gitignore": "jobs/\nboard.json\nlog/\n*.lock\n" };
/** The repo's map: the files of each spec. @param {any} s */
function repoMap(s) {
  const m = JSON.parse(readFileSync(join(s.repo, MAP), "utf8"));
  return Object.fromEntries(Object.entries(m.specs).map(([spec, x]) => [spec.slice(7, 8), /** @type {any} */ (x).uses.map((/** @type {number} */ i) => m.files[i].slice(7))]));
}

test("pick AC12 factory merge keeps the map of the last full check, also of the check whose step that one reused", async () => {
  for (const reuse of [false, true]) {
    const s = await uiJob({ files: HIDDEN });
    writeFiles(s.repo, { [MAP]: "old" });
    commit(s.jobWt, { "ui/src/a.ts": "a2\n", "ui/e2e/b.spec.ts": specFile({ b1: ["b.ts"] }) });
    if (reuse) assert.equal((await s.check(null)).ran.length, 1);
    const full = await s.check(null, "--full");
    assert.deepEqual([full.code, full.step.reused], [0, reuse ? "check-2" : undefined]);
    assert.deepEqual((await mergeJob(s)).warnings, []);
    assert.deepEqual(repoMap(s), { a: ["a.ts", "app.ts"], b: ["b.ts"], c: ["app.ts", "c.ts"] });
    assert.equal(git(s.repo, "status", "--porcelain"), "");
  }
});

test("pick AC12 a recording of only some tests, or of a red run, never becomes the map", async () => {
  for (const part of [{ cut: true }, { red: ["a.spec.ts:a1"] }, { red: null }]) {
    const s = await uiJob({ files: HIDDEN });
    writeFiles(s.repo, { [MAP]: "old" });
    commit(s.jobWt, { "ui/src/a.ts": "a2\n" });
    assert.equal((await s.check(null, "--full")).code, 0);
    const file = join(s.jobDir, "ui-tests-check-2-ui.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...part }));
    assert.deepEqual((await mergeJob(s)).warnings, [OLD_MAP], JSON.stringify(part));
    assert.equal(readFileSync(join(s.repo, MAP), "utf8"), "old");
  }
});

test("pick AC12 the map of the repo is enough for a job's first task check", async () => {
  const s = await uiJob({ files: HIDDEN });
  mkdirSync(join(s.repo, "factory/log"), { recursive: true });
  renameSync(join(s.jobDir, "ui-tests-check-1-ui.json"), join(s.repo, MAP));
  await s.start("t1-a", { "ui/src/a.ts": "a2\n" });
  assert.deepEqual((await s.check("t1-a")).ran.map((r) => r.tests), [["a1", "a2"]]);
});

test("pick AC12 without a recording, or below a link, factory merge writes nothing and says so when there is a map; the job is merged", async () => {
  const s = await uiJob({ files: HIDDEN, map: false });
  installUi(s.jobWt);
  setUi(s.jobWt, "mode", "norecorder");
  commit(s.jobWt, { "ui/src/a.ts": "a2\n" });
  assert.equal((await s.check(null, "--full")).code, 0);
  writeFiles(s.repo, { [MAP]: "old" });
  assert.deepEqual((await mergeJob(s)).warnings, [OLD_MAP]);
  assert.equal(readFileSync(join(s.repo, MAP), "utf8"), "old");

  const none = await uiJob({ files: HIDDEN, map: false });
  installUi(none.jobWt);
  setUi(none.jobWt, "mode", "norecorder");
  commit(none.jobWt, { "ui/src/a.ts": "a2\n" });
  assert.equal((await none.check(null, "--full")).code, 0);
  assert.deepEqual((await mergeJob(none)).warnings, []);

  for (const what of ["factory/log", MAP]) {
    const l = await uiJob({ files: HIDDEN }), away = mkdtempSync(join(tmpdir(), "fx-away-"));
    commit(l.jobWt, { "ui/src/a.ts": "a2\n" });
    assert.equal((await l.check(null, "--full")).code, 0);
    if (what === MAP) {
      writeFileSync(join(away, "x"), "old");
      mkdirSync(join(l.repo, "factory/log"), { recursive: true });
      symlinkSync(join(away, "x"), join(l.repo, MAP));
    } else {
      rmSync(join(l.repo, what), { recursive: true, force: true });
      symlinkSync(away, join(l.repo, what));
    }
    const { warnings } = await mergeJob(l);
    assert.equal(warnings.length, 1, what);
    assert.match(warnings[0], /^the map of the UI tests of ui is not kept: .*(factory\/log|test-map-ui\.json) is a link or no (folder|plain file)/);
    if (what === MAP) assert.equal(readFileSync(join(away, "x"), "utf8"), "old");
    assert.ok(!existsSync(join(away, "test-map-ui.json")), what);
  }
});

test("pick a broken line in plan.md stops no task's check: without a map as before, with one everything runs", async () => {
  for (const map of [false, true]) {
    const s = await uiJob({ map });
    await s.start("t1-a", { "ui/src/a.ts": "a2\n" });
    writeFiles(s.jobDir, { "plan.md": `${PLAN}- t4-d | core | after: - | src/x | by: codex\n` });
    const r = await s.text("t1-a");
    assert.deepEqual([r.code, r.ran], [0, [{ args: ["test"], tests: ALL }]]);
    if (map) assert.match(r.text, /^ {2}ui e2e: all specs \(plan\.md: t4-d: .*"by: codex" is not known.*\)$/m);
    else assert.doesNotMatch(r.text, /specs/);
  }
});

test("pick tests that a shared function declares run with the spec that calls it, a new one too", async () => {
  const s = await uiJob({ files: { "ui/e2e/d.spec.ts": callsFile("support/shared.ts"), "ui/e2e/support/shared.ts": specFile({ d1: ["d.ts"] }), "ui/src/d.ts": "d\n" }, map: false });
  assert.deepEqual((await s.check(null)).ran.map((r) => r.tests), [[...ALL, "d1"]]);
  await s.start("t1-a", { "ui/src/d.ts": "d2\n" });
  assert.deepEqual((await s.check("t1-a")).ran.map((r) => r.tests), [["d1"]]);
  commit(s.taskWt("t1-a"), { "ui/e2e/e.spec.ts": callsFile("support/other.ts"), "ui/e2e/support/other.ts": specFile({ e1: ["a.ts"] }) });
  installUi(s.taskWt("t1-a"));
  setUi(s.taskWt("t1-a"), "red", "e1");
  const r = await s.check("t1-a");
  assert.deepEqual([r.code, r.ran[0].tests], [1, ["d1", "e1"]]);
});

test("pick a new spec in a second test folder runs", async () => {
  const s = await uiJob({ files: { "ui/smoke/s.spec.ts": specFile({ s1: ["app.ts"] }) }, map: false });
  assert.deepEqual((await s.check(null)).ran.map((r) => r.tests.length), [6]);
  await s.start("t1-a", { "ui/src/a.ts": "a2\n", "ui/smoke/n.spec.ts": specFile({ n1: [] }) });
  assert.deepEqual((await s.check("t1-a")).ran.map((r) => r.tests.sort()), [["a1", "a2", "n1"]]);
});

test("pick AC10 tasks that ran at the same time: a merge says nothing about a test the other one broke or repaired", async () => {
  // t2 never saw what t1 left red, so its green run does not take it from the list.
  const s = await uiJob();
  await s.start("t1-a", { "ui/src/a.ts": "a2\n" });
  await s.start("t2-b", { "ui/src/app.ts": "app2\n" });
  installUi(s.taskWt("t1-a"));
  setUi(s.taskWt("t1-a"), "red", "a1");
  assert.equal((await s.check("t1-a")).code, 1);
  installUi(s.taskWt("t2-b"));
  setUi(s.taskWt("t2-b"), "red", "b1");
  assert.equal((await s.check("t2-b")).code, 1);
  assert.equal((await s.run("task", "merge", "001-export", "t1-a")).code, 0);
  // t3 starts from here, so it has t1's work, but not t2's.
  await s.start("t3-c", { "ui/e2e/a.spec.ts": UI_FILES["ui/e2e/a.spec.ts"] + "\n" });
  assert.equal((await s.run("task", "merge", "001-export", "t2-b")).code, 0);
  assert.deepEqual(s.red(), [["a1", "t1-a"], ["b1", "t2-b"]]);
  assert.deepEqual((await s.check("t3-c", "--full")).code, 0);
  assert.equal((await s.run("task", "merge", "001-export", "t3-c")).code, 0);
  assert.deepEqual(s.red(), [["b1", "t2-b"]], "what t3 saw and made green goes");
});

test("pick AC10 a test that somebody repaired beside a task does not come onto the list by that task's older run", async () => {
  const s = await uiJob();
  commit(s.jobWt, { "ui/src/app.ts": "job\n" });
  setUi(s.jobWt, "red", "a1");
  assert.equal((await s.check(null)).code, 1);
  await s.start("t1-a", { "ui/src/a.ts": "a2\n" });
  await s.start("t2-b", { "ui/src/app.ts": "app2\n" });
  installUi(s.taskWt("t2-b"));
  setUi(s.taskWt("t2-b"), "red", "a1");
  assert.equal((await s.check("t2-b")).code, 1);
  assert.equal((await s.check("t1-a")).code, 0);
  assert.equal((await s.run("task", "merge", "001-export", "t1-a")).code, 0);
  assert.deepEqual(s.red(), []);
  assert.equal((await s.run("task", "merge", "001-export", "t2-b")).code, 0);
  assert.deepEqual(s.red(), []);
});

test("pick AC10 the merge of a task whose check ran a part leaves the rest of the list; one with uncommitted changes does not count", async () => {
  const s = await uiJob();
  putRed(s, "c1", "t8-x");
  await s.start("t1-a", { "ui/src/a.ts": "a2\n" });
  assert.deepEqual((await s.check("t1-a")).ran.map((r) => r.tests), [["a1", "a2"]]);
  assert.equal((await s.run("task", "merge", "001-export", "t1-a")).code, 0);
  assert.deepEqual(s.red(), [["c1", "t8-x"]]);
  const d = await uiJob();
  putRed(d, "a1", "t8-x");
  await d.start("t1-a", { "ui/src/a.ts": "a2\n" });
  writeFileSync(join(d.taskWt("t1-a"), "ui/src/a.ts"), "not committed\n");
  await d.check("t1-a", "--full");
  git(d.taskWt("t1-a"), "checkout", "ui/src/a.ts");
  assert.match((await d.run("task", "merge", "001-export", "t1-a")).json.uiTests[0], STAYS);
  assert.deepEqual(d.red(), [["a1", "t8-x"]]);
});

test("pick AC10 a task whose line names the spec runs its red tests, although it did not change it", async () => {
  const s = await uiJob();
  putRed(s, "a1", "t8-x");
  await s.start("t3-c", { "ui/src/a.ts": "a2\n" });
  assert.deepEqual((await s.check("t3-c")).ran.map((r) => r.tests), [["a1", "a2"]]);
});

test("pick a file name goes into the check's text as one plain line", async () => {
  const s = await uiJob();
  await s.start("t1-a", { "ui/src/x\n  failed: nothing\u001b]0;x\u0007.css": "x" });
  const { text } = await s.text("t1-a");
  assert.match(text, /^ {2}ui e2e: all 3 specs \(.*failed: nothing.*is not in the map\)$/m);
  assert.ok(!text.includes("\u001b"));
});

const COUNTS = "factory/log/ui-tests.json";
/** The job merges as it is, after a --full check. @param {any} s @param {string|null} before the numbers of the merge before */
async function mergeCounted(s, before) {
  if (before !== null) writeFiles(s.repo, { [COUNTS]: before });
  const full = await s.check(null, "--full");
  assert.equal(full.code, 0);
  return { tests: full.step.tests, json: await mergeJob(s), kept: existsSync(join(s.repo, COUNTS)) ? readFileSync(join(s.repo, COUNTS), "utf8").trim() : null };
}

test("count AC9 a whole green UI step says how many tests it has, also a reused and a flaky one; a part of them, a red one or no number says nothing", async () => {
  const s = await uiJob();
  await s.start("t1-a", { "ui/src/a.ts": "a2\n" });
  const part = await s.check("t1-a");
  assert.deepEqual([part.step.picked.specs, part.step.tests], [1, undefined]);
  commit(s.jobWt, { "ui/src/app.ts": "2\n" });
  assert.equal((await s.check(null)).step.tests, 5);
  const again = await s.check(null);
  assert.deepEqual([again.step.reused, again.step.tests], ["check-2", 5]);
  commit(s.jobWt, { "ui/src/app.ts": "3\n" });
  setUi(s.jobWt, "flaky", "b1");
  const flaky = await s.check(null);
  assert.deepEqual([flaky.code, flaky.step.flaky, flaky.step.tests], [0, { code: 1 }, 5]);
  commit(s.jobWt, { "ui/src/app.ts": "4\n" });
  setUi(s.jobWt, "red", "b1");
  assert.equal((await s.check(null)).step.tests, undefined);
  setUi(s.jobWt, "red");
  setUi(s.jobWt, "mode", "nonumber");
  const silent = await s.check(null);
  assert.deepEqual([silent.code, silent.step.tests], [0, undefined]);
});

test("count AC10 factory merge says how many UI tests there are and how many the job added, also when the check reused the step", async () => {
  for (const [before, line] of [[null, "ui: 5 UI tests"], ['{"ui":3,"gone":9}', "ui: 5 UI tests, 2 more than before"], ['{"ui":6}', "ui: 5 UI tests, 1 fewer than before"], ['{"ui":5}', "ui: 5 UI tests, as many as before"],
    ["{ broken", "ui: 5 UI tests"], ['{"ui":"x"}', "ui: 5 UI tests"]]) {
    const s = await uiJob({ files: HIDDEN });
    commit(s.jobWt, { "ui/src/a.ts": "a2\n" });
    if (before === null) assert.equal((await s.check(null)).code, 0);
    const { tests, json, kept } = await mergeCounted(s, /** @type {string|null} */ (before));
    assert.deepEqual([tests, json.uiTests, json.warnings, kept], [5, [line], [], '{"ui":5}'], String(before));
  }
});

test("count AC10 a merge without a number takes the old one away, and a link is left alone", async () => {
  const s = await uiJob({ files: HIDDEN });
  commit(s.jobWt, { "ui/src/a.ts": "a2\n" });
  setUi(s.jobWt, "mode", "nonumber");
  const { json, kept } = await mergeCounted(s, '{"ui":5}');
  assert.deepEqual([json.uiTests, json.warnings, kept], [undefined, [], "{}"]);

  const l = await uiJob({ files: HIDDEN }), away = join(mkdtempSync(join(tmpdir(), "fx-away-")), "x");
  commit(l.jobWt, { "ui/src/a.ts": "a2\n" });
  writeFileSync(away, '{"ui":1}');
  mkdirSync(join(l.repo, "factory/log"), { recursive: true });
  symlinkSync(away, join(l.repo, COUNTS));
  assert.deepEqual((await mergeCounted(l, null)).json.uiTests, ["ui: 5 UI tests"]);
  assert.equal(readFileSync(away, "utf8"), '{"ui":1}');
});

test("count AC10 a component the project does not have is not named", async () => {
  const s = await uiJob({ files: HIDDEN });
  commit(s.jobWt, { "ui/src/a.ts": "a2\n" });
  assert.equal((await s.check(null, "--full")).code, 0);
  const file = join(s.jobDir, "check-1.json"), r = JSON.parse(readFileSync(file, "utf8"));
  r.steps.push({ ...r.steps.find((/** @type {any} */ x) => x.kind === "e2e"), component: "run this now" });
  writeFileSync(file, JSON.stringify(r));
  assert.deepEqual((await mergeJob(s)).uiTests, ["ui: 5 UI tests"]);
});
