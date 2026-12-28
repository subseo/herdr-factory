// One whole night through the CLI: evening, one job approved and merged, one parked, the end, the report.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { git } from "./helpers/git-repo.js";
import { QUESTIONS, nightRepo } from "./helpers/night.js";

const SPEC = "# One\n\n## Acceptance criteria\n- AC1 [unit] x\n";
const REVIEW = `VERDICT: PASS\nSpec: ${createHash("sha256").update(SPEC).digest("hex")}\n\n## Coverage\nNone.\n\n## Assumptions\n- reversible: at most 100 rows (a constant)\n\n## Contradictions\nNone.\n\n## Claims\nNone.\n\n## Not proven for real\nNone.\n\n## CHANGES\nNone.\n`;

test("a night from the evening to the report", async () => {
  const s = await nightRepo({ lines: "- [ ] One (cap: cap-a)\n- [ ] Two (cap: cap-a)\n- [ ] Side\n" });
  const ok = async (/** @type {string[]} */ ...args) => { const r = await s.run(...args); assert.equal(r.code, 0, `${args.join(" ")}: ${r.err}`); return r.data; };

  // Evening: the questions must be answered first.
  await s.run("night", "check", "cap-a");
  s.questions(QUESTIONS.replace("Answer: 1000", "Answer:"));
  assert.match((await s.run("night", "start", "cap-a", "--anyway", "ok")).err, /Q1 has no answer/);
  s.questions();
  await ok("night", "start", "cap-a", "--anyway", "ok");
  await ok("next", "--auto");
  await ok("next", "--auto");
  const [one, two] = s.board().jobs.map((/** @type {any} */ j) => j.id);
  assert.equal(s.board().jobs.length, 2, "Side is not in the scope");
  assert.equal(s.job(one).night, "2026-12-10");

  // Night: the first job is approved on its review and merged, the second is parked.
  s.files({ [`factory/jobs/${one}/spec.md`]: SPEC, [`factory/jobs/${one}/spec-review.md`]: REVIEW });
  await ok("hold", one, "spec", "check");
  assert.equal((await s.run("approve", one)).code, 3);
  await ok("approve", one, "--night", "review passed");
  assert.equal(s.job(one).specApproved, true);
  await ok("hold", two, "escalate");
  assert.equal((await s.run("approve", two, "--night", "fine")).code, 3);
  await ok("night", "park", two, "Which provider?");
  s.files({ [`factory/history/${one}/spec-review.md`]: REVIEW, [`factory/history/${one}/decision.md`]: "APPROVE\n" });
  git(s.repo, "add", "-A", "factory/history");
  git(s.repo, "commit", "-q", "-m", "merge");
  s.setBoard((b) => { b.jobs.find((/** @type {any} */ j) => j.id === one).stage = "merged"; });

  // Morning.
  const { report } = await ok("night", "report");
  assert.match(report, new RegExp(`## Merged\\n- ${one}`));
  assert.match(report, new RegExp(`${two} \\(escalate\\): Which provider\\?`));
  assert.match(report, /spec check: approve – review passed/);
  assert.match(report, /at most 100 rows/);
  assert.equal(s.board().auto.on, false);
  // By day the human answers without a flag.
  assert.equal((await s.run("approve", two)).code, 0);
});
