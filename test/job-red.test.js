// Which test steps are red in a job, from the files of its checks.
import assert from "node:assert/strict";
import { mkdtempSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { redOpen } from "../src/job-red.js";

const E2E = { component: "ui", kind: "e2e", command: "e2e" }, UNIT = { component: "ui", kind: "test", command: "unit" };
/** A job folder with these results, one a minute. @param {[string, object[]][]} checks */
function jobWith(checks) {
  const dir = mkdtempSync(join(tmpdir(), "fx-red-"));
  checks.forEach(([name, steps], i) => {
    writeFileSync(join(dir, `${name}.json`), JSON.stringify({ steps }));
    utimesSync(join(dir, `${name}.json`), 1000 + i * 60, 1000 + i * 60);
  });
  return dir;
}
/** @param {string} dir @returns {Promise<Record<string, string[]|null>>} */
const open = async (dir) => Object.fromEntries([...await redOpen(dir)].map(([k, { specs }]) => [JSON.parse(k)[1], specs && [...specs].sort()]));
const ok = (/** @type {object} */ step, more = {}) => ({ ...step, code: 0, ...more }), bad = (/** @type {object} */ step) => ({ ...step, code: 1 });

test("red in any check of the job, its tasks or the runner, until a whole run or the job's own choice is green", async () => {
  assert.deepEqual(await open(jobWith([])), {});
  for (const name of ["check-1", "check-t1-a-1", "check-runner-1", "partial-check-1"]) assert.deepEqual(await open(jobWith([[name, [bad(UNIT), bad({ ...UNIT, kind: "gate" })]]])), { test: null }, name);
  const red = /** @type {[string, object[]]} */ (["check-t1-a-1", [bad(E2E), bad(UNIT)]]);
  assert.deepEqual(await open(jobWith([red, ["check-t1-a-2", [ok(UNIT), ok(E2E, { picked: {}, cut: { task: "t1-a", key: "k" } })]]])), { e2e: null }, "a task's choice may have left the red one out");
  assert.deepEqual(await open(jobWith([red, ["check-1", [ok(UNIT), ok(E2E, { picked: {}, cut: { level: "smoke", key: "k" } })]]])), {});
  assert.deepEqual(await open(jobWith([red, ["check-1", [ok(E2E, { cut: { level: "smoke", key: "k" }, leftOut: [] })]]])), { test: null, e2e: null });
  assert.deepEqual(await open(jobWith([["check-1", [ok(UNIT)]], ["check-t1-a-1", [bad(UNIT)]]])), { test: null }, "the newest one counts");
  for (const job of ["check-1", "check-runner-1"]) {
    assert.deepEqual(await open(jobWith([[job, [bad(UNIT)]], ["check-t2-b-1", [ok(UNIT)]]])), { test: null }, "another task's worktree may not have the code that is red");
    assert.deepEqual(await open(jobWith([[job, [bad(UNIT)]], ["check-runner-2", [ok(UNIT)]]])), {});
  }
  assert.deepEqual(await open(jobWith([["check-t1-a-1", [bad(UNIT)]], ["check-t2-b-1", [ok(UNIT)]]])), { test: null });
  assert.deepEqual(await open(jobWith([["check-t1-a-1", [bad(UNIT)]], ["check-t1-a-2", [ok(UNIT)]]])), {});
  assert.deepEqual(await open(jobWith([["check-1", [bad(UNIT)]], ["check-t1-a-1", [bad(UNIT)]], ["check-t1-a-2", [ok(UNIT)]]])), { test: null }, "the job's own stays");
  assert.deepEqual(await open(jobWith([["check-1", [bad(UNIT)]], ["check-2", [ok({ ...UNIT, command: "another" })]]])), {}, "the same step with a new command");
  assert.deepEqual(await open(jobWith([["check-9", [bad(UNIT)]], ["check-10", [ok(UNIT)]]])), {});
});

test("the specs of the red tests come from the recording of that check; all of them while the step stays red", async () => {
  const dir = jobWith([["check-1", [bad(E2E)]], ["check-t1-a-2", [bad(E2E)]]]);
  const record = (/** @type {string} */ check, /** @type {string[]|null} */ red) => writeFileSync(join(dir, `ui-tests-${check}-ui.json`), JSON.stringify({ component: "ui", command: "e2e", head: "h", cut: false, red,
    root: "e2e", dirs: ["e2e"], files: [], tests: { 1: { spec: "e2e/a.spec.ts", project: "", title: ["a"] }, 2: { spec: "e2e/b.spec.ts", project: "", title: ["b"] } }, specs: {} }));
  record("check-1", ["1"]);
  assert.deepEqual(await open(dir), { e2e: null }, "one of them nobody knows");
  record("check-t1-a-2", ["2"]);
  assert.deepEqual(await open(dir), { e2e: ["e2e/a.spec.ts", "e2e/b.spec.ts"] });
  record("check-1", null);
  assert.deepEqual(await open(dir), { e2e: null });
});

test("a link or a broken file says nothing", async () => {
  const dir = jobWith([["check-1", [bad(UNIT)]]]);
  symlinkSync(join(dir, "check-1.json"), join(dir, "check-2.json"));
  writeFileSync(join(dir, "check-3.json"), "{");
  assert.deepEqual(await open(dir), { test: null });
  assert.deepEqual(await open(join(dir, "none")), {});
});
