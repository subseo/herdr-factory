// factory test: repeated and long test runs in a slot of the mid or long queue, with one time limit for all runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { liveHolders, takeSlot } from "../src/slots.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { CONFIG, lastJson, startedJob } from "./helpers/job-setup.js";

/** No test may hang: on time out its `after` still frees the slots its command waits for. */
const LIMIT = { timeout: 60_000 };
const MIN = 60_000;
/** Each run adds a line to ran.txt; the third one is red. */
const THIRD_FAILS = 'echo run >> ran.txt; [ "$(wc -l < ran.txt)" -ne 3 ] || exit 7';

const alive = (/** @type {number} */ pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const read = (/** @type {string[]} */ ...path) => readFileSync(join(...path), "utf8");
const ran = (/** @type {string} */ dir) => read(dir, "ran.txt").trim().split("\n").length;
/** The first line of the text a command printed. @param {{output: string[]}} c */
const firstLine = (c) => c.output.join("\n").split("\n")[0];

/** Holds `n` slots of a pool until `release`, at the latest until the test ends: no waiting command outlives it.
 *  @param {import("node:test").TestContext} t @param {string} home @param {string} pool @param {number} n */
async function hold(t, home, pool, n) {
  /** @type {(() => Promise<void>)[]} */
  const held = [];
  for (let i = 0; i < n; i++) held.push((await takeSlot(home, pool, n, { job: `09${i}-busy` })).release);
  const release = async () => { await Promise.all(held.map((r) => r())); };
  t.after(release);
  return release;
}

/** Starts `factory test 001-export` and waits for the first line it says on stderr. @param {ReturnType<typeof import("./helpers/fake-ctx.js").fakeCtx>} c @param {...string} args */
async function startWaiting(c, ...args) {
  let ended = false;
  const done = main(["test", "001-export", "--json", ...args], c).finally(() => { ended = true; });
  while (!c.errors.length) {
    if (ended) throw new Error(`it ended and waited for nothing: ${c.output.join("\n")}`);
    await new Promise((r) => setTimeout(r, 5));
  }
  return { done, ended: () => ended };
}

/** Lets the clock jump, so a run takes minutes at once. @param {import("node:test").TestContext} t */
function clock(t) {
  const real = Date.now;
  let ahead = 0;
  t.mock.method(Date, "now", () => real() + ahead);
  return { jump: (/** @type {number} */ ms) => { ahead += ms; } };
}

test("--repeat stops at the first red run; the result and the log say what each run did (AC 18)", async () => {
  const s = await startedJob();
  const c = s.ctx();
  assert.equal(await main(["test", "001-export", "--repeat", "5", "--json", "--", THIRD_FAILS], c), 1);
  const r = lastJson(c);
  assert.deepEqual([r.runs.length, r.red, r.ok, r.queue], [3, 1, false, "mid"]);
  assert.equal(ran(s.jobWt), 3);
  assert.deepEqual(r.runs.map((/** @type {any} */ x) => [Object.keys(x), x.code, typeof x.seconds]), [0, 0, 7].map((code) => [["code", "seconds"], code, "number"]));
  const { runs, seconds, ...rest } = r;
  assert.equal(typeof seconds, "number");
  assert.deepEqual(rest, { n: 1, task: null, dir: s.jobWt, command: THIRD_FAILS, repeat: 5, red: 1, timedOut: false, queue: "mid", waitedMs: 0,
    head: git(s.jobWt, "rev-parse", "HEAD"), ok: false, log: join(s.jobDir, "test-1.log") });
  assert.deepEqual(JSON.parse(read(s.jobDir, "test-1.json")), r);
  const log = read(s.jobDir, "test-1.log");
  assert.ok(log.includes(`# factory test 001-export at ${r.head}\n$ ${THIRD_FAILS}\n`), log);
  assert.match(log, /\n# run 1 of 5\n→ exit 0 \([\d.]+s\)\n\n# run 2 of 5\n→ exit 0 \([\d.]+s\)\n\n# run 3 of 5\n→ exit 7 \([\d.]+s\)\n$/);
  assert.deepEqual(await liveHolders(s.home, "check-mid"), [], "the slot is given back");
});

test("--keep-going counts the red runs instead (AC 18)", async () => {
  const s = await startedJob();
  const c = s.ctx();
  assert.equal(await main(["test", "001-export", "--repeat", "5", "--keep-going", "--json", "--", THIRD_FAILS], c), 1);
  const r = lastJson(c);
  assert.deepEqual([r.runs.length, r.red, r.ok, r.timedOut], [5, 1, false, false]);
  assert.equal(ran(s.jobWt), 5);
});

test("--keep-going stops after a run that printed too much: every further one would print as much", async () => {
  const s = await startedJob(), c = s.ctx();
  const { sh } = c;
  c.sh = (command, opts) => sh(command, { ...opts, maxBytes: 20_000 });
  assert.equal(await main(["test", "001-export", "--repeat", "5", "--keep-going", "--json", "--", "yes | head -c 300000; sleep 2"], c), 1);
  assert.deepEqual(lastJson(c).runs.map((/** @type {any} */ r) => [r.code, r.tooMuch]), [[125, true]]);
});

test("the text says how it ended, and where the log is", async () => {
  const s = await startedJob();
  /** @param {number} code @param {...string} args */
  const says = async (code, ...args) => {
    const c = s.ctx();
    assert.equal(await main(["test", "001-export", ...args], c), code);
    assert.match(c.output.join("\n"), /^.*\nlog: .*\/test-\d\.log$/);
    return firstLine(c);
  };
  assert.match(await says(0, "--", "true"), /^test-1: green \(1 run, \d+ s\)$/);
  assert.match(await says(0, "--repeat", "2", "--", "true"), /^test-2: green \(2 runs, \d+ s\)$/);
  assert.match(await says(1, "--repeat", "5", "--", THIRD_FAILS), /^test-3: red \(run 3 of 5, exit 7, \d+ s\)$/);
  assert.match(await says(1, "--repeat", "3", "--keep-going", "--", "false"), /^test-4: red \(3 runs, 3 red, \d+ s\)$/);
  assert.match(await says(1, "--keep-going", "--", "false"), /^test-5: red \(1 run, 1 red, \d+ s\)$/);
});

test("a run over the limit ends all: the limit is the queue's in REPO's file, and each run gets what is left of it", LIMIT, async (t) => {
  const s = await startedJob({ config: { ...CONFIG, queues: { mid: { minutes: 7 } } } });
  writeFiles(s.jobWt, { "factory/project.json": JSON.stringify({ ...CONFIG, queues: { mid: { minutes: 3 } } }) });
  const time = clock(t), began = Date.now();
  const c = s.ctx();
  /** @type {number[]} */
  const limits = [];
  let most = 0;
  const sh = c.sh;
  c.sh = async (command, opts) => {
    limits.push(Number(opts.timeoutMs));
    if (limits.length > 1) {
      most = Date.now() - began;
      return sh(command, { ...opts, timeoutMs: 1000 });
    }
    const r = await sh(command, opts);
    time.jump(2 * MIN);
    return r;
  };
  const command = 'echo run >> ran.txt; [ "$(wc -l < ran.txt)" -eq 1 ] || { sleep 300 & echo $! > pid.txt; wait; }';
  assert.equal(await main(["test", "001-export", "--repeat", "20", "--", command], c), 1);
  assert.ok(limits[0] <= 7 * MIN && limits[0] > 7 * MIN - most, `${limits[0]}`);
  assert.ok(limits[1] <= 5 * MIN && limits[1] >= 7 * MIN - most, `${limits[1]} ms are left after ${most} ms`);
  const r = JSON.parse(read(s.jobDir, "test-1.json"));
  assert.deepEqual([r.timedOut, r.ok, r.red, r.runs.map((/** @type {any} */ x) => x.code)], [true, false, 1, [0, 124]]);
  assert.equal(firstLine(c), "test-1: time limit (mid, 7 min) in run 2 of 20, 1 green: find out what hangs, or repeat less");
  assert.match(read(s.jobDir, "test-1.log"), /\n# run 2 of 20\n→ time limit, exit 124 \([\d.]+s\)\n$/);
  const pid = Number(read(s.jobWt, "pid.txt"));
  assert.ok(pid > 0);
  assert.equal(alive(pid), false);
});

test("with nothing left of the limit no other run starts, --keep-going or not; without another run to start it is green", LIMIT, async (t) => {
  const s = await startedJob();
  const time = clock(t);
  /** The third of its runs takes the whole limit, and ends by itself. @param {...string} args */
  const start = async (...args) => {
    const c = s.ctx();
    const sh = c.sh;
    let runs = 0;
    c.sh = async (command, opts) => {
      const r = await sh(command, opts);
      if (++runs === 3) time.jump(20 * MIN);
      return r;
    };
    const code = await main(["test", "001-export", ...args], c);
    return { code, runs, text: firstLine(c) };
  };
  assert.deepEqual(await start("--repeat", "5", "--", "true"),
    { code: 1, runs: 3, text: "test-1: time limit (mid, 20 min) after run 3 of 5, 3 green: find out what hangs, or repeat less" });
  const r = JSON.parse(read(s.jobDir, "test-1.json"));
  assert.deepEqual([r.timedOut, r.ok, r.red, r.runs.length], [true, false, 0, 3]);
  assert.match(read(s.jobDir, "test-1.log"), /→ exit 0 \([\d.]+s\)\n\n# time limit: no run 4\n$/);
  assert.deepEqual(await start("--repeat", "5", "--keep-going", "--", "false"),
    { code: 1, runs: 3, text: "test-2: time limit (mid, 20 min) after run 3 of 5, 0 green: find out what hangs, or repeat less" });
  assert.deepEqual(await start("--repeat", "3", "--", "true"), { code: 0, runs: 3, text: "test-3: green (3 runs, 1200 s)" });
});

test("both mid slots taken: it waits and says for whom, --queue long runs at once", LIMIT, async (t) => {
  const s = await startedJob();
  const release = await hold(t, s.home, "check-mid", 2);
  const c = s.ctx();
  const waiting = await startWaiting(c, "--", "true");
  assert.deepEqual(c.errors, ["waiting for a mid slot (busy: 090-busy, 091-busy)"]);
  const long = s.ctx();
  assert.equal(await main(["test", "001-export", "--queue", "long", "--json", "--", "true"], long), 0);
  assert.deepEqual([lastJson(long).n, lastJson(long).queue, lastJson(long).waitedMs, long.errors], [2, "long", 0, []]);
  assert.equal(waiting.ended(), false);
  await release();
  assert.equal(await waiting.done, 0);
  assert.deepEqual([lastJson(c).n, lastJson(c).queue], [1, "mid"]);
  assert.ok(lastJson(c).waitedMs > 0);
});

test("the queue has the slots of REPO's project.json, not of the worktree's", LIMIT, async (t) => {
  const s = await startedJob({ config: { ...CONFIG, queues: { mid: { slots: 1 } } } });
  writeFiles(s.jobWt, { "factory/project.json": JSON.stringify({ ...CONFIG, queues: { mid: { slots: 3 } } }) });
  const release = await hold(t, s.home, "check-mid", 1);
  const c = s.ctx();
  const { done } = await startWaiting(c, "--", "true");
  assert.deepEqual(c.errors, ["waiting for a mid slot (busy: 090-busy)"]);
  await release();
  assert.equal(await done, 0);
});

test("less free memory than REPO's minFreeGb and another step runs: it waits, although a slot is free", LIMIT, async (t) => {
  const s = await startedJob({ config: { ...CONFIG, minFreeGb: 6 } });
  writeFiles(s.jobWt, { "factory/project.json": JSON.stringify({ ...CONFIG, minFreeGb: 0 }) });
  // Another process that runs: a slot of this one does not count.
  const slot = join(s.home, ".cache/factory/slots/check/0");
  writeFiles(slot, { "owner.json": JSON.stringify({ pid: process.ppid, job: "002-other", task: null, project: "/p", since: "2026-12-10T11:00:00.000Z" }) });
  const free = () => { rmSync(slot, { recursive: true, force: true }); };
  t.after(free);
  const c = s.ctx({ freeGb: 5 });
  const { done } = await startWaiting(c, "--", "true");
  assert.deepEqual(c.errors, ["waiting for free memory (5 GB of 6 GB)"]);
  free();
  assert.equal(await done, 0);
});

test("a waiting test run has the rank of its job", LIMIT, async (t) => {
  const s = await startedJob();
  const b = s.board();
  b.jobs[0].stage = "merging";
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  const release = await hold(t, s.home, "check-mid", 2);
  const { done } = await startWaiting(s.ctx(), "--", "true");
  const waits = join(s.home, ".cache/factory/slots/check-mid/.wait");
  const entries = readdirSync(waits).filter((f) => /^[0-9a-f]/.test(f)).map((f) => JSON.parse(read(waits, f)));
  await release();
  assert.equal(await done, 0);
  assert.deepEqual(entries.map((e) => [e.job, e.rank]), [["001-export", 1]]);
});

test("the result names the commit of the worktree it ran in, not REPO's", async () => {
  const s = await startedJob();
  commit(s.jobWt, { "src/types.ts": "b\n" });
  const c = s.ctx();
  assert.equal(await main(["test", "001-export", "--json", "--", "true"], c), 0);
  assert.equal(lastJson(c).head, git(s.jobWt, "rev-parse", "HEAD"));
  assert.notEqual(lastJson(c).head, git(s.repo, "rev-parse", "HEAD"));
});

test("the slot says what it is for, and the command has the environment of a check step", async (t) => {
  const s = await startedJob();
  const ci = process.env.CI;
  delete process.env.CI; // the suite itself may run under CI
  t.after(() => { if (ci !== undefined) process.env.CI = ci; });
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  const command = `cp '${join(s.home, ".cache/factory/slots/check-mid/0/owner.json")}' "owner-$(ls | grep -c owner).json"; echo "$FACTORY_RUN|$CI" > run.txt`;
  assert.equal(await main(["test", "001-export", "--task", "t1-contract", "--repeat", "2", "--", command], s.ctx()), 0);
  const dir = s.taskWt("t1-contract"), run = join(s.jobDir, "test-t1-contract-1");
  const [first, second] = [0, 1].map((n) => JSON.parse(read(dir, `owner-${n}.json`)));
  assert.deepEqual([first.job, first.task, first.project], ["001-export", "t1-contract", realpathSync(s.repo)]);
  assert.deepEqual(first.work, { run, step: { component: null, kind: "factory test", command }, minutes: 20 });
  assert.deepEqual(second, first, "one time limit, so one start for all runs");
  assert.equal(read(dir, "run.txt"), `${run}|true\n`);
});

test("--task runs in the task's worktree, in a small job in the job's; without a worktree exit 3", async () => {
  const s = await startedJob({ plan: "## Tasks\n- t1 | core | after: - | src/types.ts\n- t2-api | core | after: t1 | src/api/*\n" });
  await main(["task", "start", "001-export", "t1"], s.ctx());
  assert.equal(await main(["test", "001-export", "--task", "t1", "--", "pwd"], s.ctx()), 0);
  const r = JSON.parse(read(s.jobDir, "test-t1-1.json"));
  assert.deepEqual([r.task, r.dir, r.log], ["t1", s.taskWt("t1"), join(s.jobDir, "test-t1-1.log")]);
  const log = read(s.jobDir, "test-t1-1.log");
  assert.ok(log.includes(`\n${s.taskWt("t1")}\n`), log);
  assert.match(log, /^# factory test 001-export --task t1 at [0-9a-f]{40}$/m);
  const c = s.ctx();
  assert.equal(await main(["test", "001-export", "--task", "t2-api", "--", "true"], c), 3);
  assert.match(c.errors.join("\n"), /^t2-api: no worktree at .* – factory task start 001-export t2-api$/);
  mkdirSync(join(s.jobDir, "status"), { recursive: true });
  writeFileSync(join(s.jobDir, "status/lead.json"), JSON.stringify({ size: "S" }));
  assert.equal(await main(["test", "001-export", "--task", "t2-api", "--", "true"], s.ctx()), 0);
  assert.equal(JSON.parse(read(s.jobDir, "test-t2-api-1.json")).dir, s.jobWt);
  assert.equal(existsSync(join(s.jobDir, "test-1.log")), false);
});

/** factory test and factory live find their job in one place (src/job-command.js). */
const BOTH = ["test", "live"];

test("a JOB that is no real folder: exit 3 before the number, the log and the slot", async () => {
  for (const [name, path] of [["JOB", "factory/jobs/001-export"], ["factory/jobs", "factory/jobs"]]) for (const command of BOTH) {
    const s = await startedJob();
    const outside = join(s.home, "outside");
    renameSync(join(s.repo, path), outside);
    symlinkSync(outside, join(s.repo, path));
    const files = readdirSync(s.jobDir), c = s.ctx();
    assert.equal(await main([command, "001-export", "--", "true"], c), 3, `${command} ${name}`);
    assert.deepEqual(c.errors, [`${name} is not a real folder (a symlink, file or FIFO): replace it with a real folder, then run the command again`]);
    assert.deepEqual([readdirSync(s.jobDir), existsSync(join(s.home, ".cache/factory/slots"))], [files, false]);
  }
});

test("a job without its worktree: exit 3 before the number, the log and the slot, also for a small job's task", async () => {
  const s = await startedJob();
  mkdirSync(join(s.jobDir, "status"), { recursive: true });
  writeFileSync(join(s.jobDir, "status/lead.json"), JSON.stringify({ size: "S" }));
  rmSync(s.jobWt, { recursive: true });
  const files = readdirSync(s.jobDir);
  for (const command of BOTH) for (const task of [[], ["--task", "t1"]]) {
    const c = s.ctx();
    assert.equal(await main([command, "001-export", ...task, "--", "true"], c), 3, [command, ...task].join(" "));
    assert.deepEqual(c.errors, [`001-export: no worktree at ${s.jobWt} – factory job start 001-export`]);
  }
  assert.deepEqual([readdirSync(s.jobDir), existsSync(join(s.home, ".cache/factory/slots"))], [files, false]);
});

test("wrong arguments: exit 2 with the usage, and nothing is written", async () => {
  const s = await startedJob();
  for (const args of [["--repeat", "0", "--", "true"], ["--repeat", "x", "--", "true"], ["--repeat", "1.5", "--", "true"], ["--queue", "short", "--", "true"], [], ["--"]]) {
    const c = s.ctx();
    assert.equal(await main(["test", "001-export", ...args], c), 2, args.join(" "));
    assert.match(c.errors.join("\n"), /usage: factory test <job> \[--task <task>\] \[--repeat <n>\] \[--keep-going\] \[--queue mid\|long\] \[--size small\|medium\|large\] \[--bring <path>\]… \[--dir <worktree>\] -- <command>$/, args.join(" "));
  }
  assert.deepEqual(readdirSync(s.jobDir).filter((f) => f.startsWith("test-")), []);
});

test("REPO's project.json cannot be read: a warning, and the default queues", async () => {
  const s = await startedJob();
  writeFiles(s.jobWt, { "factory/project.json": JSON.stringify(CONFIG) });
  writeFiles(s.repo, { "factory/project.json": "{" });
  const c = s.ctx();
  assert.equal(await main(["test", "001-export", "--", "true"], c), 0);
  assert.equal(c.errors.length, 1, c.errors.join("\n"));
  assert.match(c.errors[0], /^factory\/project\.json in the main checkout cannot be read \(.*\): this test run uses the default queues$/);
});

test("factory gate counts no test run: it still asks for a check", async () => {
  const s = await startedJob();
  assert.equal(await main(["test", "001-export", "--", "true"], s.ctx()), 0);
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  assert.match(lastJson(c).problems.join("\n"), /no check at HEAD yet: factory check 001-export/);
});

test("AC13 a run that prints too much says so", LIMIT, async () => {
  const s = await startedJob({ config: CONFIG });
  const c = s.ctx(), sh = c.sh;
  c.sh = (command, opts) => sh(command, { ...opts, maxBytes: 100_000 });
  assert.equal(await main(["test", "001-export", "--", "yes 0123456789 | head -c 2000000; sleep 2"], c), 1);
  assert.match(firstLine(c), /^test-1: red \(run 1 of 1, exit 125, more than 200 MB of output, \d+ s\)$/);
});
