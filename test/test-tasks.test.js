import { test } from "node:test";
import assert from "node:assert/strict";
import { isTestTask, jobNeedsTests, readAcs, uncovered } from "../src/test-tasks.js";
import { validateConfig } from "../src/config.js";
import { parsePlanTasks } from "../src/plan.js";
import { EXAMPLE } from "./helpers/fixtures.js";

test("isTestTask: only a line with the mark", () => {
  const [a, b] = parsePlanTasks("- t1-x | core | after: - | src/*\n- t2-accept | core | after: t1 | tests/a.js | by: test-writer");
  assert.equal(isTestTask(a), false);
  assert.equal(isTestTask(b), true);
});

test("readAcs reads the forms real specs use", () => {
  for (const line of ["- **AC1** [unit] Given x", "**AC1 [unit] – x.**", "### AC1 [unit] x", "### AC1 `[unit]` x", "* AC1 [integration]: x",
    "**AC1 [unit, e2e]**", "1. **AC1** [live] x", "| AC1 | [e2e] | x |", "- [ ] AC1 [unit] x", "- `AC1` [unit] x", "  - **AC1:** x (long) [unit]", "- AC1 [manual, unit] x"])
    assert.deepEqual(readAcs(`# Spec\n\n${line}\n`), { testable: [1], untagged: [] }, line);
  assert.deepEqual(readAcs("### AC3 (CAP-AC3) [integration] x\n### AC12 [unit] y\n### AC4 [review] z\n- AC5 [manual] z"), { testable: [3, 12], untagged: [] });
});

test("readAcs: running text defines nothing, an AC without a known kind is untagged, one tagged line is enough", () => {
  assert.deepEqual(readAcs("The export (AC1) is big, see [unit].\nCAP-AC3 [unit] is the capability's.\n> as AC2 [unit] says"), { testable: [], untagged: [] });
  assert.deepEqual(readAcs("- **AC1** Given x\n- **AC2** [fast] x\n- **AC3** [unit] x"), { testable: [3], untagged: [1, 2] });
  // A later list of test cases repeats the id without the kind.
  assert.deepEqual(readAcs("### AC1 [unit] x\n\n- AC1: Given … When … Then"), { testable: [1], untagged: [] });
  assert.deepEqual(readAcs("- AC2 [unit] x\r\n- AC1 [e2e] y\r\n"), { testable: [1, 2], untagged: [] });
});

test("readAcs: a kind on a wrapped line of the AC's paragraph counts, one in its test cases does not", () => {
  assert.deepEqual(readAcs("**AC1** – Letters give their base,\ninside words. `[unit]`\n- Given x\n### AC2: The reader\nProven by `[integration]` and `[unit]`."), { testable: [1, 2], untagged: [] });
  assert.deepEqual(readAcs("**AC1** Long,\nwrapped.\n- Given a [unit] test\n\n**AC2** x\n\n[unit] text\n**AC3** x\n**AC4** [unit] y"), { testable: [4], untagged: [1, 2, 3] });
  assert.deepEqual(readAcs("# AC13 is the title\n\n### AC1 [review] It reads\nnot as a [unit] test."), { testable: [], untagged: [] });
});

test("uncovered: an AC is named in a file's path or text; AC30 and CAP-AC3 are not AC3", () => {
  const file = (/** @type {string} */ text, path = "tests/a.test.js") => [{ path, text }];
  for (const f of [file('test("AC3 rejects")'), file("", "tests/ac3-ports.sh"), file("def test_ac3_rejects():"), file("fn ac3() {}")])
    assert.deepEqual(uncovered([3], f), [], JSON.stringify(f));
  for (const f of [file("AC30"), file("CAP-AC3"), file("cap-ac3 and AC31"), [], file("mac3")])
    assert.deepEqual(uncovered([3], f), [3], JSON.stringify(f));
  assert.deepEqual(uncovered([1, 2, 3], [...file("AC1"), ...file("AC3", "b")]), [2]);
});

test("jobNeedsTests: a test-writer job, a component on main, a testable or untagged AC", () => {
  const cfg = validateConfig(structuredClone(EXAMPLE)), none = validateConfig({ version: 1 });
  const spec = "- **AC1** [unit] x";
  assert.equal(jobNeedsTests({ testWriter: true }, spec, cfg), true);
  assert.equal(jobNeedsTests({ testWriter: true }, "- **AC1** x", cfg), true);
  assert.equal(jobNeedsTests({}, spec, cfg), false);
  assert.equal(jobNeedsTests({ testWriter: true, codexOff: true }, spec, cfg), false);
  assert.equal(jobNeedsTests({ testWriter: true }, spec, none), false);
  assert.equal(jobNeedsTests({ testWriter: true }, "- **AC1** [review] x\n- **AC2** [manual] y", cfg), false);
});
