// The runner (AC14): what the checks of tasks left out runs in the background, and the job's own check takes its results.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { withLock } from "../src/lock.js";
import { ownId } from "../src/process-id.js";
import { inState, stateFile, waitForRunner } from "../src/runner-state.js";
import { startRunner } from "../src/runner.js";
import { layersOf } from "../src/vm-layers.js";
import { poolState, takeRoom } from "../src/vm-pool.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { lastJson } from "./helpers/job-setup.js";
import { VM, assertClean, msb, step, vmJob } from "./helpers/vm-job.js";

const PLAN = "## Tasks\n- t1-a | app | after: - | src/a.ts, lib/a.ts\n- t2-b | app | after: - | src/b.ts\n";
/** Red as long as a file says so; `slow` takes as long as the test wants. */
const APP = "echo app ran; test ! -e src/broken", LIB = "true";
const config = (/** @type {object} */ app = {}) => ({ version: 1, vm: VM, components: { app: { paths: ["src/**"], test: APP, ...app }, lib: { paths: ["lib/**"], test: LIB } } });
const until = async (/** @type {() => unknown} */ is) => { for (let i = 0; i < 3000 && !await is(); i++) await new Promise((r) => { setTimeout(r, 5); }); };

/** A job whose task checks leave out the app's test, because it usually takes 14 min. @param {object} [app] */
async function runnerJob(app = {}) {
  const c = config(app), command = c.components.app.test, s = await vmJob(c, { plan: PLAN, files: { "lib/x.ts": "x\n" } });
  for (let n = 1; n <= 9; n++) writeFiles(s.repo, { [`factory/jobs/000-old/check-${n}.json`]: JSON.stringify({ machine: { cpu: "Test CPU", cores: 24 },
    steps: [{ component: "app", kind: "test", command, code: 0, seconds: 8400, place: "vm", cores: 4, memoryGb: 8 }] }) });
  const from = msb.calls().length;
  const j = { ...s, command,
    /** How often the app's test has run in a VM. */
    ran: () => msb.calls().slice(from).filter((a) => a.at(-1) === command).length,
    /** @param {string[]} args @param {number} [code] */
    async run(args, code = 0) {
      const ctx = s.ctx();
      assert.equal(await main([...args, "--json"], ctx), code, [...ctx.output, ...ctx.errors].join("\n"));
      return { r: lastJson(ctx), calls: ctx.calls, errors: ctx.errors.join("\n") };
    },
    /** Builds a task and merges it. @param {string} task @param {Record<string, string>} files */
    async task(task, files) {
      if (!existsSync(s.taskWt(task))) await j.run(["task", "start", "001-export", task]);
      commit(s.taskWt(task), files);
      const checked = (await j.run(["check", "001-export", "--task", task])).r;
      return { checked, merged: await j.run(["task", "merge", "001-export", task]) };
    },
    found: (/** @type {number} */ n) => JSON.parse(readFileSync(join(s.jobDir, `check-runner-${n}.json`), "utf8")) };
  return j;
}
const startsRunner = (/** @type {any[]} */ calls) => calls.filter((c) => JSON.stringify(c).includes('"factory","runner"')).length;
const sent = (/** @type {any[]} */ calls) => calls.map((c) => JSON.stringify(c)).filter((c) => c.includes("Runner: red"));

test("AC14 the merge of a task starts the runner, which runs once what the task's check left out; the job's check reuses it", async () => {
  const s = await runnerJob(), { checked, merged } = await s.task("t1-a", { "src/a.ts": "a\n", "lib/a.ts": "a\n" });
  assert.deepEqual(checked.later.map((/** @type {any} */ l) => l.component), ["app"]);
  assert.deepEqual([s.ran(), startsRunner(merged.calls)], [0, 1]);
  const { r, calls } = await s.run(["runner"]);
  assert.deepEqual(r.ran, [{ job: "001-export", name: "check-runner-1", ok: true, red: [] }]);
  assert.deepEqual([s.ran(), sent(calls).length], [1, 0]);
  assert.deepEqual(s.found(1).steps.map((/** @type {any} */ st) => [st.component, st.kind, st.code, st.place]), [["app", "test", 0, "vm"]]);
  assert.deepEqual((await s.run(["runner"])).r, { ran: [] }, "nothing changed: nothing runs twice");
  const job = (await s.check()).r;
  assert.equal(step(job, "test").reused, "check-runner-1");
  assert.equal(s.ran(), 1);
  assertClean(s);
});

test("AC14 red reaches the lead once, with the tasks and the log; a task's check runs the step then, and the repaired code runs again", async () => {
  const s = await runnerJob();
  await s.task("t1-a", { "src/a.ts": "a\n", "src/broken": "x\n", "lib/a.ts": "a\n" }).catch(() => {});
  if (!existsSync(join(s.jobWt, "src/broken"))) {
    // The file is not in the task's line: it comes with the job branch.
    git(s.taskWt("t1-a"), "rm", "-q", "src/broken");
    git(s.taskWt("t1-a"), "commit", "-qm", "without");
    await s.run(["task", "merge", "001-export", "t1-a"]);
    commit(s.jobWt, { "src/broken": "x\n" });
  }
  const first = await s.run(["runner"]);
  assert.equal(first.r.ran[0].ok, false);
  assert.equal(sent(first.calls).length, 1);
  assert.match(sent(first.calls)[0], /app test, changed by t1-a.*check-runner-1\.log.*before factory gate/);
  assert.deepEqual((await s.run(["runner"])).r, { ran: [] }, "red on the same files is known");
  assert.equal(s.ran(), 2, "the red run and its second one");

  await s.run(["task", "start", "001-export", "t2-b"]);
  commit(s.taskWt("t2-b"), { "src/b.ts": "b\n" });
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--task", "t2-b", "--json"], c), 1);
  assert.deepEqual([lastJson(c).later, step(lastJson(c), "test").component], [undefined, "app"], "red there: nobody leaves it out");

  git(s.jobWt, "rm", "-q", "src/broken");
  git(s.jobWt, "commit", "-qm", "repair");
  const again = await s.run(["runner"]);
  assert.deepEqual([again.r.ran[0].ok, sent(again.calls).length], [true, 0]);
  assertClean(s);
});

/** The runner with a clock that ticks, at a step that lasts until `go`. */
async function longStep() {
  const s = await runnerJob({ test: "i=0; while [ ! -e \"$HOME/../go\" ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done" });
  await s.task("t1-a", { "src/a.ts": "a\n", "lib/a.ts": "a\n" });
  const c = s.ctx();
  c.every = (_, fn) => { const t = setInterval(fn, 20).unref(); return () => clearInterval(t); };
  const done = main(["runner", "--json"], c);
  await until(() => s.ran() === 1);
  return { s, c, done, go: () => { for (const vm of msb.vms()) writeFileSync(msb.file("vms", vm, "fx/go"), ""); } };
}

test("AC14 the runner gives its room to a check that waits, and starts again behind it", async () => {
  const { s, c, done, go } = await longStep(), ctx = s.ctx();
  const owner = { project: "/other", job: "002", task: null, rank: 2, since: 1 };
  const large = await takeRoom(ctx, { size: "large", owner });
  // 14 cores are for checks: 8 and the runner's 4 are gone.
  const mine = await takeRoom(ctx, { size: "medium", owner });
  await until(() => /another check needs the room/.test(c.errors.join("\n")));
  assert.match(c.errors.join("\n"), /another check needs the room/);
  assert.equal((await poolState(ctx)).running.some((h) => h.rank === 4), false);
  assert.equal(existsSync(join(s.jobDir, "check-runner-1.json")), false);
  await large.release();
  await mine.release();
  await until(() => s.ran() === 2);
  go();
  assert.equal(await done, 0);
  assert.deepEqual(lastJson(c).ran.map((/** @type {any} */ r) => [r.name, r.ok]), [["check-runner-2", true]]);
  assertClean(s);
});

test("AC14 the job's check waits for a step the runner is at, and the runner does not give way then", async () => {
  const { s, done, go } = await longStep(), c = s.ctx();
  const check = main(["check", "001-export", "--json"], c);
  await until(() => c.errors.some((e) => /the runner is at a step/.test(e)));
  const ctx = s.ctx(), owner = { project: "/other", job: "002", task: null, rank: 2, since: 1 }, large = await takeRoom(ctx, { size: "large", owner });
  const mine = takeRoom(ctx, { size: "medium", owner });
  await new Promise((r) => { setTimeout(r, 200); });
  assert.equal(s.ran(), 1);
  go();
  assert.equal(await done, 0);
  await (await mine).release();
  await large.release();
  assert.equal(await check, 0, c.output.join("\n"));
  assert.match(step(lastJson(c), "test").reused, /check-runner-1$/);
  assert.equal(s.ran(), 1);
  assertClean(s);
});

test("the runner looks around once at a time: on a busy machine its looks would pile up and keep the checks from its file", async () => {
  const s = await runnerJob();
  await s.task("t1-a", { "src/a.ts": "a\n", "lib/a.ts": "a\n" });
  const c = s.ctx();
  /** @type {any} */
  let look;
  c.every = (_, fn) => { look ??= fn; return () => {}; };
  const done = main(["runner", "--json"], c);
  await until(() => look);
  // Somebody else has the file, so the first look cannot end.
  const soon = (/** @type {Promise<void>} */ p) => Promise.race([p.then(() => true), new Promise((r) => { setTimeout(() => r(false), 300); })]);
  const first = await withLock(`${stateFile(c, s.repo)}.lock`, async () => {
    const one = look();
    assert.deepEqual([await soon(one), await soon(look())], [false, true], "a look beside one that is not done does nothing");
    return { one };
  }, "busy");
  await first.one;
  await withLock(`${stateFile(c, s.repo)}.lock`, async () => { assert.equal(await soon(look()), false, "the next one looks again"); }, "busy");
  assert.equal(await done, 0);
});

test("what the runner has finished while a check was reading the code is not run a second time", async () => {
  const s = await runnerJob();
  await s.task("t1-a", { "src/a.ts": "a\n", "lib/a.ts": "a\n" });
  await s.run(["runner"]);
  const file = join(s.jobDir, "check-runner-1.json"), text = readFileSync(file, "utf8"), c = s.ctx(), run = c.run;
  rmSync(file);
  // The check asks git for the state of the code, reads the earlier results, and asks git again: the runner ends just then.
  let reads = 0;
  c.run = async (cmd, args, opts) => {
    if (args.includes("status") && ++reads === 2) writeFileSync(file, text);
    return run(cmd, args, opts);
  };
  assert.equal(await main(["check", "001-export", "--json"], c), 0, c.errors.join("\n"));
  assert.equal(step(lastJson(c), "test").reused, "check-runner-1", `git status calls: ${reads}`);
  assert.equal(s.ran(), 1);
});

test("AC14 one runner per repo: a second start only asks the first to look once more; a dead one counts for nothing", async () => {
  const s = await runnerJob(), c = s.ctx();
  assert.equal(await startRunner(c, s.repo), null);
  assert.equal(startsRunner(c.calls), 1);
  await inState(c, s.repo, (state) => { state.id = ownId(); state.seen = Date.now(); });
  assert.equal(await startRunner(c, s.repo), null);
  assert.equal(startsRunner(c.calls), 1);
  assert.deepEqual((await s.run(["runner"])).r, { already: true });
  await inState(c, s.repo, (state) => { Object.assign(state, { id: { ...ownId(), pid: 2 ** 22 + 1 }, job: "001-export", system: "x", running: [{ key: "k", files: "f" }] }); });
  assert.equal(await waitForRunner(c, s.repo, { job: "001-export", system: "x", steps: [{ key: "k", files: "f" }] }), false);
  assert.equal(await inState(c, s.repo, (state) => state.asked), 2);
});

test("AC14 uncommitted changes in the job worktree are the lead's: the runner leaves that job", async () => {
  const s = await runnerJob();
  await s.task("t1-a", { "src/a.ts": "a\n", "lib/a.ts": "a\n" });
  writeFileSync(join(s.jobWt, "src/a.ts"), "half\n");
  assert.deepEqual((await s.run(["runner"])).r, { ran: [] });
  assert.equal(s.ran(), 0);
});

test("AC14 with nothing left to run it makes a newer base, at most every four hours", async () => {
  const s = await runnerJob();
  await s.check();
  commit(s.repo, { "lib/new.ts": "n\n" });
  const { file } = layersOf(s.ctx(), s.repo), bases = () => JSON.parse(readFileSync(file, "utf8")).items.filter((/** @type {any} */ i) => i.kind === "base");
  const from = msb.calls().length, old = bases()[0];
  await s.run(["runner"]);
  assert.equal(msb.calls().slice(from).filter((a) => a[0] === "create").length, 0, "the base is young");
  const state = JSON.parse(readFileSync(file, "utf8"));
  for (const i of state.items) i.made = Date.now() - 5 * 60 * 60_000;
  writeFileSync(file, JSON.stringify(state));
  await s.run(["runner"]);
  assert.deepEqual(bases().map((/** @type {any} */ b) => b.main).at(-1), git(s.repo, "rev-parse", "HEAD").trim());
  assert.ok(!msb.layers().includes(old.name), "no layer needs the old one any more");
});

test("a main that has moved only outside the components, by a backlog line, needs no newer base", async () => {
  const s = await runnerJob();
  await s.check();
  const { file } = layersOf(s.ctx(), s.repo), made = () => msb.calls().filter((a) => a[0] === "create").length;
  const change = (/** @type {(item: any) => void} */ fn) => { const state = JSON.parse(readFileSync(file, "utf8")); state.items.forEach(fn); writeFileSync(file, JSON.stringify(state)); };
  change((i) => { i.made = Date.now() - 5 * 60 * 60_000; });
  commit(s.repo, { "factory/backlog.md": "- [ ] a line\n", "factory/history/001.json": "{}\n", "docs/x.md": "x\n" });
  const from = made();
  await s.run(["runner"]);
  assert.equal(made(), from);
  change((i) => { if (i.main) i.main = "0".repeat(40); });
  await s.run(["runner"]);
  assert.equal(made(), from + 1, "a commit git does not know says nothing");
  change((i) => { i.made = Date.now() - 5 * 60 * 60_000; });
  const project = JSON.parse(readFileSync(join(s.repo, "factory/project.json"), "utf8"));
  commit(s.repo, { "factory/project.json": JSON.stringify({ ...project, minFreeGb: 3 }) });
  await s.run(["runner"]);
  assert.equal(made(), from + 1, "a setting no build reads");
  commit(s.repo, { "factory/project.json": JSON.stringify({ ...project, components: { ...project.components, lib: { ...project.components.lib, setup: "true" } } }) });
  await s.run(["runner"]);
  assert.equal(made(), from + 2, "a base has each component's setup");
});

test("AC14 a project without vm has no runner", async () => {
  const s = await vmJob({ ...config(), vm: undefined }, { plan: PLAN });
  const c = s.ctx();
  assert.equal(await main(["runner"], c), 2);
  assert.match(c.errors.join("\n"), /has no vm/);
});

for (const isRed of [false, true]) test(`AC14 a check does not wait for a runner that is itself still in line, and what it has run ${isRed ? "red" : "green"} the runner does not run once more`, async () => {
  const s = await runnerJob();
  await s.task("t1-a", { "src/a.ts": "a\n", "lib/a.ts": "a\n", ...(isRed ? { "src/broken": "" } : {}) });
  const ctx = s.ctx(), owner = { project: "/other", job: "002", task: null, rank: 1, since: 1 }, rooms = [await takeRoom(ctx, { size: "large", owner }), await takeRoom(ctx, { size: "medium", owner })];
  const runner = main(["runner", "--json"], s.ctx());
  await until(async () => (await poolState(ctx)).waiting.some((w) => w.rank === 4));
  const c = s.ctx(), check = main(["check", "001-export", "--json"], c);
  await until(async () => (await poolState(ctx)).waiting.some((w) => w.rank === 2));
  assert.deepEqual((await poolState(ctx)).waiting.map((w) => w.rank), [2, 4], "it is in line itself, before the runner");
  assert.equal(c.errors.some((e) => /the runner is at a step/.test(e)), false);
  for (const room of rooms) await room.release();
  assert.deepEqual([await check, await runner], [isRed ? 1 : 0, 0]);
  assert.equal(s.ran(), isRed ? 2 : 1, "a check repeats a red step once itself");
  assertClean(s);
});

/** Room somebody holds for the job itself. @param {any} s @param {string} run what it is: its log without `.log` @param {"small"|"medium"|"large"} [size] */
const roomOfJob = (s, run, size = "small") => takeRoom(s.ctx(), { size, owner: { project: realpathSync(s.repo), job: "001-export", task: null, rank: 2, since: 1,
  work: { run: join(s.jobDir, run), step: { component: null, kind: "test", command: "x" }, minutes: 5 } } });
const BUILT = { build: "mkdir -p built && cp src/a.ts built/a", test: "cmp src/a.ts built/a" };

test("the runner waits for the end of the job's own check, and then runs, with its build, what that check has not run", async () => {
  const s = await runnerJob(BUILT);
  await s.task("t1-a", { "src/a.ts": "a\n", "lib/a.ts": "a\n" });
  const own = await roomOfJob(s, "check-7"), done = main(["runner", "--json"], s.ctx());
  await new Promise((r) => { setTimeout(r, 400); });
  assert.deepEqual([s.ran(), (await poolState(s.ctx())).waiting.length, existsSync(join(s.jobDir, "check-runner-1.log"))], [0, 0, false]);
  await own.release();
  assert.equal(await done, 0);
  assert.deepEqual([s.ran(), s.found(1).ok, step(s.found(1), "build").code], [1, true, 0]);
  assertClean(s);
});

test("a check of the job that comes while the runner is in line: it gives its room back and never runs a test without its build", async () => {
  const s = await runnerJob(BUILT);
  await s.task("t1-a", { "src/a.ts": "a\n", "lib/a.ts": "a\n" });
  const ctx = s.ctx(), owner = { project: "/other", job: "002", task: null, rank: 1, since: 1 }, others = [await takeRoom(ctx, { size: "large", owner }), await takeRoom(ctx, { size: "medium", owner })];
  const c = s.ctx(), done = main(["runner", "--json"], c);
  await until(async () => (await poolState(ctx)).waiting.some((w) => w.rank === 4));
  const own = await roomOfJob(s, "check-7");
  for (const room of others) await room.release();
  await until(() => /another check needs the room/.test(c.errors.join("\n")));
  assert.equal(s.ran(), 0);
  await own.release();
  assert.equal(await done, 0);
  const { n, ...found } = lastJson(c).ran.map((/** @type {any} */ r) => ({ n: r.name, ok: r.ok })).at(-1);
  assert.deepEqual([found.ok, s.ran()], [true, 1], n);
  assertClean(s);
});

test("while the check of one job runs, the runner does not look at the others again and again, and a job that went wrong gets its turn after the next merge", async () => {
  const s = await runnerJob();
  await s.task("t1-a", { "src/a.ts": "a\n", "lib/a.ts": "a\n" });
  const file = join(s.repo, "factory/board.json"), board = JSON.parse(readFileSync(file, "utf8")), other = join(s.repo, "factory/jobs/002-other"), project = join(s.jobWt, "factory/project.json"), good = readFileSync(project, "utf8");
  board.jobs.push({ ...board.jobs[0], id: "002-other", branch: "factory/002-other" });
  writeFileSync(file, JSON.stringify(board));
  cpSync(s.jobDir, other, { recursive: true });
  const check = await takeRoom(s.ctx(), { size: "small", owner: { project: realpathSync(s.repo), job: "002-other", task: null, rank: 2, since: 1, work: { run: join(other, "check-3"), step: { component: null, kind: "test", command: "x" }, minutes: 5 } } });
  writeFileSync(project, "{");
  const c = s.ctx();
  let looks = 0;
  c.sleep = async () => { looks += 1; await new Promise((r) => { setTimeout(r, 2); }); };
  const done = main(["runner", "--json"], c);
  await until(() => looks > 3);
  const calls = c.calls.length, from = looks;
  await until(() => looks > from + 20);
  assert.equal(c.calls.length, calls, "no git and no msb while it waits");
  assert.equal(c.errors.filter((e) => e.startsWith("001-export: ")).length, 1, c.errors.join("\n"));
  writeFileSync(project, good);
  await startRunner(s.ctx(), s.repo);
  await until(() => s.ran() === 1);
  assert.equal(s.ran(), 1, "the other job's check still runs");
  await check.release();
  assert.equal(await done, 0);
});

test("a check that waits for disk gets that of the runner's VM", async () => {
  const { s, c, done, go } = await longStep(), dir = join(s.home, ".cache/factory/vm/copies"), copy = join(dir, "fx-check.json");
  mkdirSync(dir, { recursive: true });
  // Of another process that lives.
  writeFileSync(copy, JSON.stringify({ ...ownId(), pid: process.ppid, start: null, name: "fx-check", gb: 48, at: Date.now() - 3000, isWriting: false }));
  await new Promise((r) => { setTimeout(r, 300); });
  assert.deepEqual(c.errors, [], "it may have room: it came just now");
  await until(() => /another check needs the room/.test(c.errors.join("\n")));
  assert.match(c.errors.join("\n"), /another check needs the room/);
  await until(() => s.ran() === 2);
  await new Promise((r) => { setTimeout(r, 300); });
  assert.equal(s.ran(), 2, "once for each copy");
  rmSync(copy);
  go();
  assert.equal(await done, 0);
  assert.equal(lastJson(c).ran.at(-1).ok, true);
  assertClean(s);
});

test("a job that is merged while a new base is built: the base is not for that job, so its build goes on", async () => {
  const at = mkdtempSync(join(tmpdir(), "fx-base-")), slow = join(at, "slow"), begun = join(at, "begun");
  const s = await runnerJob({ build: `if [ -e ${slow} ]; then echo x >> ${begun}; i=0; while [ -e ${slow} ] && [ $i -lt 160 ]; do sleep 0.05; i=$((i+1)); done; fi` });
  await s.task("t1-a", { "src/a.ts": "a\n", "lib/a.ts": "a\n" });
  await s.run(["runner"]);
  const { file } = layersOf(s.ctx(), s.repo), state = JSON.parse(readFileSync(file, "utf8"));
  for (const i of state.items) i.made = Date.now() - 5 * 60 * 60_000;
  writeFileSync(file, JSON.stringify(state));
  commit(s.repo, { "src/new.ts": "n\n" });
  writeFileSync(slow, "");
  const c = s.ctx();
  c.every = (_, fn) => { const t = setInterval(fn, 20).unref(); return () => clearInterval(t); };
  const done = main(["runner", "--json"], c);
  await until(() => existsSync(begun));
  const board = join(s.repo, "factory/board.json"), b = JSON.parse(readFileSync(board, "utf8"));
  b.jobs[0].stage = "merged";
  writeFileSync(board, JSON.stringify(b));
  await new Promise((r) => { setTimeout(r, 500); });
  rmSync(slow);
  assert.equal(await done, 0);
  assert.equal(readFileSync(begun, "utf8"), "x\n", c.errors.join("\n"));
});

test("a job that is merged while the runner works for it: the runner stops at once and runs nothing more for it", async () => {
  const at = join(mkdtempSync(join(tmpdir(), "fx-over-")), "began"), s = await runnerJob({ test: `touch ${at}; sleep 20` });
  await s.task("t1-a", { "src/a.ts": "a\n", "lib/a.ts": "a\n" });
  const c = s.ctx();
  c.every = (_, fn) => { const t = setInterval(fn, 20).unref(); return () => clearInterval(t); };
  const done = main(["runner", "--json"], c);
  await until(() => existsSync(at));
  const from = Date.now(), file = join(s.repo, "factory/board.json"), board = JSON.parse(readFileSync(file, "utf8"));
  board.jobs.find((/** @type {any} */ j) => j.id === "001-export").stage = "merged";
  writeFileSync(file, JSON.stringify(board));
  assert.equal(await done, 0, c.errors.join("\n"));
  assert.ok(Date.now() - from < 12_000, "it did not wait for the end of the test");
  assert.match(c.errors.join("\n"), /the job has ended: its steps are stopped/);
  assert.deepEqual([lastJson(c).ran, (await poolState(s.ctx())).running], [[], []]);
  assertClean(s);
});

test("a factory test of the job is not its check: the runner goes on beside it", async () => {
  const s = await runnerJob(BUILT);
  await s.task("t1-a", { "src/a.ts": "a\n", "lib/a.ts": "a\n" });
  const own = await roomOfJob(s, "test-3");
  await s.run(["runner"]);
  assert.deepEqual([s.ran(), s.found(1).ok], [1, true]);
  await own.release();
  assertClean(s);
});

test("tools AC7: the runner that gives way behind the installation of the tools does not install them again", async () => {
  const at = mkdtempSync(join(tmpdir(), "fx-slow-")), slow = join(at, "slow"), begun = join(at, "begun"), installed = join(at, "installed");
  const build = `if [ -e ${slow} ]; then touch ${begun}; i=0; while [ -e ${slow} ] && [ $i -lt 160 ]; do sleep 0.05; i=$((i+1)); done; fi`;
  const s = await vmJob({ ...config({ build }), vm: { ...VM, setup: [`echo x >> ${installed}`] } }, { plan: PLAN });
  await s.check();
  const ctx = s.ctx(), { file } = layersOf(ctx, s.repo), items = () => JSON.parse(readFileSync(file, "utf8")).items, times = () => readFileSync(installed, "utf8").trim().split("\n").length;
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), items: items().map((/** @type {any} */ i) => ({ ...i, made: Date.now() - 8 * 24 * 60 * 60_000 })) }));
  commit(s.repo, { "src/new.ts": "n\n" });
  writeFileSync(slow, "");
  const c = s.ctx();
  c.every = (_, fn) => { const t = setInterval(fn, 20).unref(); return () => clearInterval(t); };
  const done = main(["runner", "--json"], c);
  await until(() => existsSync(begun));
  assert.equal(times(), 2, "they were over a week old");
  const large = await takeRoom(ctx, { size: "large", owner: { project: "/other", job: "002", task: null, rank: 2, since: 1 } });
  rmSync(slow);
  await large.release();
  assert.equal(await done, 0);
  assert.match(c.errors.join("\n"), /another check needs the room/);
  assert.equal(times(), 2);
  assert.equal(items().findLast((/** @type {any} */ i) => i.kind === "base").main, git(s.repo, "rev-parse", "HEAD").trim());
  assertClean(s);
});

test("the runner gives its room back also while the tools of a new base are installed", async () => {
  const at = mkdtempSync(join(tmpdir(), "fx-slow-")), slow = join(at, "slow"), begun = join(at, "begun");
  const s = await vmJob({ ...config(), vm: { ...VM, setup: [`if [ -e ${slow} ]; then touch ${begun}; i=0; while [ -e ${slow} ] && [ $i -lt 160 ]; do sleep 0.05; i=$((i+1)); done; fi`] } }, { plan: PLAN });
  await s.check();
  const ctx = s.ctx(), { file } = layersOf(ctx, s.repo), items = () => JSON.parse(readFileSync(file, "utf8")).items;
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), items: items().map((/** @type {any} */ i) => ({ ...i, made: Date.now() - 8 * 24 * 60 * 60_000 })) }));
  commit(s.repo, { "src/new.ts": "n\n" });
  writeFileSync(slow, "");
  const c = s.ctx();
  c.every = (_, fn) => { const t = setInterval(fn, 20).unref(); return () => clearInterval(t); };
  const done = main(["runner", "--json"], c);
  await until(() => existsSync(begun));
  assert.ok(existsSync(begun), "tools of over a week are installed anew");
  const owner = { project: "/other", job: "002", task: null, rank: 2, since: 1 }, from = Date.now(), large = await takeRoom(ctx, { size: "large", owner });
  assert.ok(Date.now() - from < 6_000 && existsSync(slow), "it did not wait for the end of the installation");
  rmSync(slow);
  await large.release();
  assert.equal(await done, 0);
  assert.equal(items().filter((/** @type {any} */ i) => i.kind === "base").at(-1).main, git(s.repo, "rev-parse", "HEAD").trim(), "behind it the base is made after all");
  assertClean(s);
});

test("AC3 the runner does nothing while main has vm off", async () => {
  const s = await runnerJob();
  await s.task("t1-a", { "src/a.ts": "a\n", "lib/a.ts": "a\n" });
  commit(s.repo, { "factory/project.json": JSON.stringify({ ...config(), vm: { on: false, ...VM } }) });
  const ctx = s.ctx();
  await main(["runner", "--json"], ctx);
  assert.equal(s.ran(), 0);
});

const UI = { paths: ["ui/**"], test: "echo ui unit", e2e: "echo ui e2e" };
/** A job with two UI tasks whose UI steps are both left out of a task's check. @param {string[]} [lines] more task lines */
async function uiRunnerJob(lines = []) {
  const s = await vmJob({ version: 1, vm: VM, components: { ui: { ...UI, inTask: { test: "never" } } } }, { plan: `## Tasks\n${["t1-list | ui | after: - | ui/list.ts", "t2-detail | ui | after: - | ui/detail.ts, src/types.ts", ...lines].map((l) => `- ${l}\n`).join("")}` });
  const run = async (/** @type {string[]} */ args) => {
    const ctx = s.ctx();
    assert.equal(await main([...args, "--json"], ctx), 0, [...ctx.output, ...ctx.errors].join("\n"));
    return { r: lastJson(ctx), calls: ctx.calls };
  };
  const ran = async () => (await run(["runner"])).r.ran.flatMap((/** @type {any} */ x) => JSON.parse(readFileSync(join(s.jobDir, `${x.name}.json`), "utf8")).steps.filter((/** @type {any} */ st) => !st.reused && st.kind !== "setup").map((/** @type {any} */ st) => `${st.component} ${st.kind}`));
  return { ...s, run, ran,
    /** @param {string} task @param {Record<string, string>} files */
    async task(task, files) {
      if (!existsSync(s.taskWt(task))) await run(["task", "start", "001-export", task]);
      commit(s.taskWt(task), files);
      const { later } = (await run(["check", "001-export", "--task", task])).r;
      return { later: (later ?? []).map((/** @type {any} */ l) => l.kind), merged: await run(["task", "merge", "001-export", task]) };
    } };
}

test("waits AC7 the runner runs a left-out test at once, but the UI step only after the last task of the UI is merged", async () => {
  const s = await uiRunnerJob(), first = await s.task("t1-list", { "ui/list.ts": "1\n" });
  assert.deepEqual([first.later, startsRunner(first.merged.calls)], [["test", "e2e"], 1]);
  assert.deepEqual(await s.ran(), ["ui test"]);
  // The last one runs it itself when it fits: here it is left out for its time.
  for (let n = 1; n <= 9; n++) writeFiles(s.repo, { [`factory/jobs/000-old/check-${n}.json`]: JSON.stringify({ machine: { cpu: "Test CPU", cores: 24 },
    steps: [{ component: "ui", kind: "e2e", command: UI.e2e, code: 0, seconds: 8400, place: "vm", cores: 4, memoryGb: 8 }] }) });
  assert.deepEqual((await s.task("t2-detail", { "ui/detail.ts": "2\n" })).later, ["test", "e2e"]);
  assert.deepEqual((await s.ran()).sort(), ["ui e2e", "ui test"]);
  assert.deepEqual(await s.ran(), []);
});

test("waits AC7 an open task of the test-writer holds the runner's UI step up, but not with Codex off", async () => {
  const s = await uiRunnerJob(["t3-accept | ui | after: - | ui/accept.ts | by: test-writer"]);
  await s.task("t1-list", { "ui/list.ts": "1\n" });
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ tasks: { "t1-list": "merged", "t2-detail": "merged" } }) });
  assert.deepEqual(await s.ran(), ["ui test"]);
  const file = join(s.repo, "factory/board.json"), board = JSON.parse(readFileSync(file, "utf8"));
  board.jobs[0].codexOff = true;
  writeFileSync(file, JSON.stringify(board));
  assert.deepEqual(await s.ran(), ["ui e2e"]);
});

test("waits AC7 the merge of a task in the job worktree of a grown job starts the runner for what waited for it", async () => {
  const s = await uiRunnerJob(), file = join(s.repo, "factory/board.json"), board = JSON.parse(readFileSync(file, "utf8"));
  board.jobs[0].inJobWorktree = ["t2-detail"];
  writeFileSync(file, JSON.stringify(board));
  await s.task("t1-list", { "ui/list.ts": "1\n" });
  assert.deepEqual(await s.ran(), ["ui test"]);
  commit(s.jobWt, { "ui/detail.ts": "2\n" });
  const { calls } = await s.run(["task", "merge", "001-export", "t2-detail"]);
  assert.equal(startsRunner(calls), 1);
  assert.ok((await s.ran()).includes("ui e2e"));
});
