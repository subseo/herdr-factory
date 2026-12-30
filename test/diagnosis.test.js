// Reading JOB/diagnosis.md: what counts as a verdict and a way to fix it, and when the job must ask the human.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixValue, parseDiagnosis, stopReason, wayLines } from "../src/diagnosis.js";
import { factoryError } from "./helpers/assert.js";

/** @param {{verdict?: string, fix?: string, cause?: string, reproduced?: string}} [o] */
const doc = ({ verdict = "VERDICT: PROVEN", fix = "1. Move the edge (src/a.js), S", cause = "src/a.js:3 takes `>`.\n\nMore.", reproduced = "`node a.js` → wrong, 3 of 3" } = {}) =>
  `# Diagnosis: table\n${verdict}\n\n## Report\n"VERDICT: NO BUG, they said"\n\n## Reproduced\n${reproduced}\n\n## Cause\n${cause}\n\n## Fix\n${fix}\n\n## Ruled out\n1. the cache – off, same result\n`;
const read = (/** @type {Parameters<typeof doc>[0]} */ o) => parseDiagnosis(doc(o));

test("a sound diagnosis: verdict, the cause's first paragraph, one way over several lines", () => {
  assert.deepEqual(read({ fix: "1. Move the edge\n   in src/a.js\n   - and its test\n\nWhy: small." }),
    { verdict: "PROVEN", ways: ["Move the edge in src/a.js - and its test"], cause: "src/a.js:3 takes `>`.", problems: [] });
  assert.deepEqual(parseDiagnosis(doc().replaceAll("\n", "\r\n")), read({}));
});

test("the verdict: marks and a remark behind it are fine; the format's own line, another word and the report's quote are none", () => {
  for (const [line, want] of [["**VERDICT:** PROVEN", "PROVEN"], ["VERDICT: `NOT PROVEN`", "NOT PROVEN"], ["verdict: no bug.", "NO BUG"], ["VERDICT: PROVEN – with the real file", "PROVEN"],
    ["VERDICT: NOT PROVEN (needs the real provider)", "NOT PROVEN"], ["VERDICT: PROVEN | NOT PROVEN | NO BUG", null], ["VERDICT: LIKELY", null], ["VERDICT: PROVENISH", null], ["", null]])
    assert.equal(read({ verdict: /** @type {string} */ (line) }).verdict, want, String(line));
  assert.match(read({ verdict: "" }).problems.join(), /no line VERDICT/);
});

test("the ways: several, none, and what nobody can pick from", () => {
  assert.deepEqual(read({ fix: "1. small\n2) big" }).ways, ["small", "big"]);
  for (const none of ["None.", "- None.", "none", "None. It works as the docs say.", "None – works as decided"]) assert.deepEqual([read({ fix: none }).ways, read({ fix: none }).problems], [[], []]);
  assert.match(read({ fix: "None of these is safe" }).problems.join(), /no numbered way/);
  assert.deepEqual(read({ fix: "1. Move the edge:\n   1. in a.js\n   2. in b.js\n\n   ```\n1. a log\n   ```\n2. big" }).ways, ["Move the edge: 1. in a.js 2. in b.js", "big"]);
  // Nothing may hide a second way: the job would build without the human's pick.
  assert.deepEqual(read({ fix: "1. small\n   ```if (!x) return```\n2. big" }).ways, ["small ```if (!x) return```", "big"]);
  for (const second of ["**2.** big", "- 2. big", "**2. big**"]) assert.equal(read({ fix: `1. small\n${second}` }).ways.length, 2, second);
  assert.match(read({ fix: "1. small\n```\n2. big" }).problems.join(), /code block under ## Fix never ends/);
  assert.match(read({ fix: "- small\n- big" }).problems.join(), /no numbered way/);
  assert.match(read({ fix: "1. small\n1. big" }).problems.join(), /not numbered 1, 2, 3/);
  assert.match(read({ fix: "2. big" }).problems.join(), /not numbered/);
  assert.match(read({ fix: "" }).problems.join(), /## Fix is missing or empty/);
});

test("a missing part is named; a heading inside a code block is none", () => {
  assert.deepEqual(read({ cause: "", reproduced: "" }).problems, ["## Reproduced is missing or empty", "## Cause is missing or empty"]);
  assert.deepEqual(parseDiagnosis("").problems.length, 4);
  assert.deepEqual(read({ reproduced: "```\n## Fix\n1. old\n2. older\n```" }).ways, ["Move the edge (src/a.js), S"]);
});

test("the human must answer unless the cause is proven and there is one way", () => {
  const why = (/** @type {Parameters<typeof doc>[0]} */ o, diagnose = "fix") => stopReason(/** @type {any} */ ({ diagnose }), read(o));
  assert.equal(why({}), null);
  assert.match(why({}, "only") ?? "", /only for the analysis/);
  assert.match(why({ verdict: "VERDICT: NOT PROVEN" }) ?? "", /the verdict is NOT PROVEN/);
  assert.match(why({ verdict: "VERDICT: NO BUG" }) ?? "", /NO BUG/);
  assert.match(why({ fix: "1. a\n2. b" }) ?? "", /names 2 ways/);
  assert.match(why({ fix: "None." }) ?? "", /names no way/);
});

test("--fix takes a number from 1 or none; a way is shown on one line", () => {
  assert.deepEqual([undefined, "1", "12", "None"].map(fixValue), [null, "1", "12", "none"]);
  for (const bad of ["0", "x", "", "1.5", "123"]) assert.throws(() => fixValue(bad), factoryError(/--fix takes the number of a way/, 2));
  assert.deepEqual(wayLines(read({ fix: `1. a\u001b[31m b\n2. ${"x".repeat(400)}` })).map((l) => l.length), ["fix 1: a [31m b".length, 307]);
});

test("a very long line of blanks with a lone \\r or U+2028 in it is read at once", () => {
  for (const head of ["## ", "VERDICT:", "1. "]) for (const br of ["\r", "\u2028", ""]) {
    const from = performance.now();
    parseDiagnosis(`${head}${" ".repeat(60_000)}a${br}b\n## Fix\n${head}${" ".repeat(60_000)}a${br}b`);
    assert.ok(performance.now() - from < 1000, `${head}${JSON.stringify(br)}`);
  }
});
