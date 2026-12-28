import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stepTimes } from "../src/step-times.js";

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
