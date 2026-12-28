// JOB/spec-review.md: a pass counts only for the spec it was written for.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSpecReview, specReviewProblem } from "../src/spec-review.js";

const SPEC = "# Export\n\nAC1 [unit] …\n";
const HASH = createHash("sha256").update(SPEC).digest("hex");
const GOOD = "- settled: CSV uses commas (brief B2)\n- reversible: at most 100 rows (one constant)\n";

/** @param {{verdict?: string, spec?: string, assumptions?: string}} [o] */
const review = ({ verdict = "PASS", spec = `Spec: ${HASH}\n`, assumptions = GOOD } = {}) =>
  `VERDICT: ${verdict}\n${spec}\n## Coverage\n| B1 | AC1 |\n\n## Assumptions\n${assumptions}\n## Not proven for real\nNone.\n\n## CHANGES\nNone.\n`;

/** A job folder with this spec-review.md. @param {string|null} text */
function job(text) {
  const dir = mkdtempSync(join(tmpdir(), "fx-specrev-"));
  writeFileSync(join(dir, "spec.md"), SPEC);
  if (text !== null) writeFileSync(join(dir, "spec-review.md"), text);
  return dir;
}

test("a PASS for the current spec with settled and reversible assumptions has no problem", async () => {
  assert.equal(await specReviewProblem(job(review())), null);
  assert.equal(await specReviewProblem(job(review({ assumptions: "None.\n" }))), null);
  assert.equal(await specReviewProblem(job(review({ spec: `Spec: ${HASH.toUpperCase()}\n` }).replaceAll("\n", "\r\n"))), null);
});

test("no review file, or a link to a good one, is no pass", async () => {
  assert.match(await specReviewProblem(job(null)) ?? "", /^no JOB\/spec-review\.md yet/);
  const dir = job(review());
  renameSync(join(dir, "spec-review.md"), join(dir, "elsewhere.md"));
  symlinkSync(join(dir, "elsewhere.md"), join(dir, "spec-review.md"));
  assert.match(await specReviewProblem(dir) ?? "", /^no JOB\/spec-review\.md yet/);
});

test("another verdict is no pass", async () => {
  for (const verdict of ["CHANGES", "HUMAN"])
    assert.match(await specReviewProblem(job(review({ verdict }))) ?? "", new RegExp(`VERDICT: ${verdict}, not PASS`));
  // Only a real verdict line counts, not the first word of the text.
  assert.match(await specReviewProblem(job(review().replace("VERDICT: PASS", "PASS, all good"))) ?? "", /has no VERDICT line/);
});

test("a spec changed after its review, a review without the hash and a missing spec are no pass", async () => {
  const dir = job(review());
  writeFileSync(join(dir, "spec.md"), `${SPEC}AC2 (B1)\n`);
  assert.match(await specReviewProblem(dir) ?? "", /spec\.md changed after its review/);
  assert.match(await specReviewProblem(job(review({ spec: "" }))) ?? "", /spec\.md changed after its review/);
  const none = job(review());
  renameSync(join(none, "spec.md"), join(none, "old.md"));
  assert.match(await specReviewProblem(none) ?? "", /no JOB\/spec\.md/);
});

test("a PASS that lists a decision for the human, an assumption without a class or no assumptions section is no pass", async () => {
  assert.match(await specReviewProblem(job(review({ assumptions: `${GOOD}- Human: Delete old files\n` }))) ?? "", /a human must decide: Delete old files/);
  assert.match(await specReviewProblem(job(review({ assumptions: "- **human:** Delete old files\n" }))) ?? "", /a human must decide: Delete old files/);
  assert.match(await specReviewProblem(job(review({ assumptions: "- Limit 8 MiB\n" }))) ?? "", /assumption without settled, reversible or human: Limit 8 MiB/);
  assert.match(await specReviewProblem(job(review().replace("## Assumptions", "## Notes"))) ?? "", /has no ## Assumptions section/);
});

test("parseSpecReview reads the assumptions over several lines and what is not proven", () => {
  const r = parseSpecReview(review({ assumptions: "- reversible: one\n  more\n- reversible: two\n" }).replace("real\nNone.", "real\n- AC2: only a stub\n"));
  assert.deepEqual(r.assumptions, [{ kind: "reversible", text: "one more" }, { kind: "reversible", text: "two" }]);
  assert.deepEqual([r.verdict, r.spec, r.unclear, r.notProven], ["PASS", HASH, [], ["AC2: only a stub"]]);
  assert.deepEqual(parseSpecReview(review()).notProven, []);
});

test("a PASS fails closed: another list form, text after None., an item under CHANGES or a missing section is no pass", async () => {
  const problem = async (/** @type {string} */ text) => await specReviewProblem(job(text)) ?? "";
  for (const line of ["* human: Delete old files", "1. human: Delete old files", "None.\n\n- human: Delete old files", "- settled: x (a)\n* human: Delete old files",
    "- settled: x (a)\n  human: Delete old files", "Human: Delete old files"])
    assert.match(await problem(review({ assumptions: `${line}\n` })), /a human must decide: Delete old files/, line);
  assert.match(await problem(review({ assumptions: "| limit | 8 MiB |\n" })), /assumption without settled, reversible or human: \| limit/);
  assert.match(await problem(review().replace("## CHANGES\nNone.", "## CHANGES\n- AC1 proves less – say so")), /lists a change: AC1 proves less/);
  for (const s of ["Coverage", "CHANGES"]) assert.match(await problem(review().replace(`## ${s}`, "## Other")), new RegExp(`has no ## ${s} section`));
});
