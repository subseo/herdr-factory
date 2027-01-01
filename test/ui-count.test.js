// The number of UI tests (src/ui-count.js). How it goes through a check, a merge and --spent: test/check-pick.test.js, test/time-spent.test.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isCount, testsIn, testsInLog } from "../src/ui-count.js";

test("count AC9 the number is what Playwright says when it begins, also in colour and behind other output", () => {
  assert.equal(testsIn("\n> playwright test\n\nvite build\n\nRunning 2908 tests using 8 workers\n\n  2908 passed (19.6m)\n"), 2908);
  assert.equal(testsIn("\u001b[2mRunning 1 test using 1 worker\u001b[22m\r\n"), 1);
  for (const other of ["", "12 passed", "it says Running 5 tests using 2 workers here", "Running 0 tests using 0 workers", "Running 99999999999 tests using 1 worker", "\n".repeat(1e6)]) assert.equal(testsIn(other), null, other);
});

test("count a number nobody can believe is none", () => {
  assert.deepEqual([1, 2908, 0, -1, 1.5, 1e99, NaN, "5", null, undefined].map(isCount), [true, true, ...Array(8).fill(false)]);
});

test("count only the log's part from the start of the step on is read, and a missing log is no error", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "fx-count-")), "x.log"), first = "Running 7 tests using 1 worker\n";
  writeFileSync(file, `${first}Running 9 tests using 1 worker\n`);
  assert.deepEqual([await testsInLog(file, 0), await testsInLog(file, first.length), await testsInLog(file, 9999), await testsInLog(`${file}.no`, 0)], [7, 9, null, null]);
});
