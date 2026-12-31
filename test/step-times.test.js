import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stepKey } from "../src/affected.js";
import { muchTemp, stepTimes, testNeededMuch, usualTimes } from "../src/step-times.js";

const repoDir = () => mkdtempSync(join(tmpdir(), "fx-times-"));
/** Writes factory/jobs/<job>/<name> with the file time `at` (seconds). */
function result(/** @type {string} */ repo, /** @type {string} */ name, /** @type {object[]|string} */ steps, at = 1000, job = "001") {
  const dir = join(repo, "factory/jobs", job);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), typeof steps === "string" ? steps : JSON.stringify({ steps }));
  utimesSync(join(dir, name), at, at);
}
const step = (/** @type {number} */ seconds, /** @type {object} */ more = {}) =>
  ({ component: "backend", kind: "test", command: "pytest", code: 0, seconds, ...more });

test("the median per step over job and task results of all jobs", async () => {
  const repo = repoDir();
  result(repo, "check-1.json", [step(10), step(4, { component: null, kind: "gate", command: "lint" })], 1, "001");
  result(repo, "check-t1-a-1.json", [step(50)], 2, "001");
  result(repo, "check-2.json", [step(20), step(6, { component: null, kind: "gate", command: "lint" })], 3, "002");
  assert.deepEqual((await stepTimes(repo)).sort((a, b) => a.kind.localeCompare(b.kind)), [
    { component: null, kind: "gate", command: "lint", median: 5, runs: 2 },
    { component: "backend", kind: "test", command: "pytest", median: 20, runs: 3 },
  ]);
});

test("only the newest 20 runs of a step count, by file time", async () => {
  const repo = repoDir();
  // Names sort the other way round than the times.
  for (let i = 1; i <= 25; i++) result(repo, `check-${i}.json`, [step(i <= 5 ? 1000 : 10)], 100 - i);
  const [old] = await stepTimes(repo);
  assert.deepEqual([old.median, old.runs], [10, 20]);
  const repo2 = repoDir();
  for (let i = 1; i <= 25; i++) result(repo2, `check-${i}.json`, [step(i <= 15 ? 1000 : 10)], i);
  const [times] = await stepTimes(repo2);
  assert.deepEqual([times.median, times.runs], [505, 20]);
});

test("green and timed-out runs count, reused and other red ones do not; a rerun counts its last run", async () => {
  const repo = repoDir();
  result(repo, "check-1.json", [step(30, { runs: [20, 10], flaky: { code: 1 } })], 1);
  result(repo, "check-2.json", [step(1210, { code: 124, runs: [10, 1200], retried: true, timedOut: true })], 2);
  result(repo, "check-3.json", [step(0, { reused: "check-1" })], 3);
  result(repo, "check-4.json", [step(1, { code: 1 })], 4);
  result(repo, "check-5.json", [step(40, { code: 1, runs: [20, 20], retried: true })], 5);
  result(repo, "check-6.json", [step(100)], 6);
  const [times] = await stepTimes(repo);
  assert.deepEqual([times.median, times.runs], [100, 3]);
});

test("a step with rerun counts its longer run: one of the two is only a part of the suite, its queue has to fit the whole one", async () => {
  for (const [more, want] of /** @type {[object, number][]} */ ([
    [{ rerun: "red", runs: [240, 12], flaky: { code: 1 } }, 240], [{ rerun: "red", runs: [240, 12], flaky: { code: 1 }, whole: false }, 240], [{ rerun: "red", runs: [3, 240], flaky: { code: 1 } }, 240],
    [{ rerun: "red", code: 124, runs: [240, 1200], retried: true, timedOut: true }, 1200],
    [{ rerun: "red" }, 252], [{ runs: [240, 12], flaky: { code: 1 } }, 12],
  ])) {
    const repo = repoDir();
    result(repo, "check-1.json", [step(252, more)]);
    assert.deepEqual((await stepTimes(repo)).map((t) => [t.median, t.runs]), [[want, 1]], JSON.stringify(more));
  }
});

test("a step with rerun and runs that are no numbers is left out", async () => {
  const repo = repoDir();
  result(repo, "check-1.json", [step(5, { rerun: "red", runs: [] }), step(5, { rerun: "red", runs: ["9", 3] }), step(5, { rerun: "red", runs: [null, 3] })]);
  assert.deepEqual(await stepTimes(repo), []);
});

test("partial files, broken files, links and files beside the job folders are left out", async () => {
  const repo = repoDir();
  result(repo, "check-1.json", [step(10)]);
  result(repo, "partial-check-2.json", [step(500)]);
  result(repo, "live-1.json", [step(500)]);
  result(repo, "check-3.json", "{not json");
  result(repo, "check-4.json", "null");
  result(repo, "check-5.json", JSON.stringify({ steps: "no" }));
  result(repo, "check-6.json", [/** @type {any} */ (null), step(10, { command: 3 }), step(10, { seconds: "9" })]);
  writeFileSync(join(repo, "factory/jobs/NIGHT-REPORT.md"), "# Night\n");
  mkdirSync(join(repo, "factory/jobs/001/check-7.json"));
  symlinkSync(join(repo, "factory/jobs/001/check-1.json"), join(repo, "factory/jobs/001/check-8.json"));
  symlinkSync(join(repo, "factory/jobs/001"), join(repo, "factory/jobs/002"));
  const times = await stepTimes(repo);
  assert.deepEqual(times.map((t) => [t.median, t.runs]), [[10, 1]]);
});

test("no factory/jobs: nothing", async () => {
  assert.deepEqual(await stepTimes(repoDir()), []);
});

test("AC3 muchTemp: over 1 GB in one of the newest 20 runs of a step; runs on disk and red ones are runs, reused ones are none", async () => {
  const KEY = stepKey(step(1));
  /** Its runs, the newest first. @param {object[]} runs */
  const of = async (runs) => {
    const repo = repoDir();
    runs.forEach((r, i) => result(repo, `check-${i + 1}.json`, [step(1, r), step(1, { command: "other", tempGb: 0.2 })], 1000 - i));
    return [...await muchTemp(repo)];
  };
  const onDisk = Array(19).fill({});
  assert.deepEqual(await of([...onDisk, { tempGb: 1.1 }]), [KEY]);
  assert.deepEqual(await of([{}, ...onDisk, { tempGb: 1.1 }]), [], "the 21st does not count");
  assert.deepEqual(await of([{ code: 1 }, ...onDisk, { tempGb: 1.1 }]), []);
  assert.deepEqual(await of([{ reused: "check-9" }, ...onDisk, { tempGb: 1.1 }]), [KEY]);
  assert.deepEqual(await of([{ tempGb: 1 }, { tempGb: "9" }, { ramFull: "yes" }]), [], "1 GB is not much, and only a number is one");
  assert.deepEqual(await of([{ tempGb: 0.1, ramFull: true }]), [KEY]);
  assert.deepEqual(await of([]), []);
});

test("testNeededMuch: the same command of factory test in this job, whichever task ran it", async () => {
  const dir = join(repoDir(), "job");
  assert.equal(await testNeededMuch(dir, "a"), false);
  mkdirSync(dir);
  writeFileSync(join(dir, "test-t1-1.json"), JSON.stringify({ command: "a", tempGb: 3 }));
  writeFileSync(join(dir, "test-2.json"), "{");
  writeFileSync(join(dir, "check-1.json"), JSON.stringify({ command: "b", tempGb: 3 }));
  assert.deepEqual([await testNeededMuch(dir, "a"), await testNeededMuch(dir, "b")], [true, false]);
  for (let i = 3; i < 23; i++) {
    writeFileSync(join(dir, `test-${i}.json`), JSON.stringify({ command: "a" }));
    utimesSync(join(dir, `test-${i}.json`), 9e9, 9e9);
  }
  assert.equal(await testNeededMuch(dir, "a"), false);
});

test("pick a run of only some tests says nothing about the step's time, and none of its twenty pushes out the whole one that needed much RAM", async () => {
  const repo = repoDir(), cuts = [{ picked: { specs: 1, of: 9, why: "x" } }, { leftOut: [{ test: "a", since: "t1" }] }, { cut: { task: "t1", key: "k" } }];
  result(repo, "check-1.json", [step(400, { tempGb: 2 })], 1);
  for (let i = 2; i < 40; i++) result(repo, `check-t1-${i}.json`, [step(5, cuts[i % 3])], i);
  const [times] = await stepTimes(repo);
  assert.deepEqual([times.median, times.runs, [...await muchTemp(repo)]], [400, 1, [stepKey(step(1))]]);
  const other = repoDir();
  result(other, "check-t1-1.json", [step(5, { ...cuts[0], tempGb: 2 })]);
  assert.deepEqual([...await muchTemp(other)], [stepKey(step(1))], "one that needed much itself counts");
});

test("budget AC11 the usual time counts only whole green runs: one over its limit may only have met a busy machine", async () => {
  const repo = repoDir(), key = stepKey(step(0));
  result(repo, "check-1.json", [step(100)], 1);
  result(repo, "check-2.json", [step(300)], 2);
  result(repo, "check-3.json", [step(1800, { code: 124, timedOut: true })], 3);
  result(repo, "check-4.json", [step(5, { code: 1 })], 4);
  result(repo, "check-t1-a-1.json", [step(7, { picked: { specs: 1, of: 9 } })], 5);
  result(repo, "check-5.json", "no json", 6);
  assert.deepEqual([...await usualTimes(repo)], [[key, 200]]);
  const slow = repoDir();
  result(slow, "check-1.json", [step(1800, { code: 124, timedOut: true })]);
  assert.equal((await usualTimes(slow)).size, 0);
});
