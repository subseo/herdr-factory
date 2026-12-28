// Job 021 (Lock approved fix findings), end to end through the CLI: approve stores approvedFix,
// factory findings refuses changes after the findings check, rework sets decisions and keeps
// approvedFix in step, the gate escalates a mismatch, and a fix finding needs its own lane's line.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { commit, writeFiles } from "./helpers/git-repo.js";
import { reviewRepo, run, sends, setManager, setPicks } from "./helpers/job-setup.js";

const CHECKED = "## Checked\n- src – read every file\n";
const SKIP_UI = "VERDICT: SKIPPED – no changed file matches ui/**\n";
const LOCKED = (/** @type {string} */ ids) => `001-audit left the findings check (approved as fix: ${ids}): only the human changes a decision now – `
  + "factory rework 001-audit <note-file> F<n>=fix|backlog|drop";

/** findings.md with F1 (security), F2 (code), F3 (architecture) and the given decisions; a null leaves the finding out.
 *  @param {(string|null)[]} d */
const findingsMd = (d) => `# Findings – 001-audit

Target: src
Lanes: security, code, architecture · skipped: ux (x), ui (x)
${[
  d[0] && `\n## F1 – src/a.js:12\nSeverity: changes · Lanes: security · Decision: ${d[0]}\nno check of x → add a check\n`,
  d[1] && `\n## F2 – src/b.js:3\nSeverity: polish · Lanes: code · Decision: ${d[1]}\nlong name → shorten it\n`,
  d[2] && `\n## F3 – (no file)\nSeverity: follow-up · Lanes: architecture · Decision: ${d[2]}\nErrors are swallowed → log them\n`,
].filter(Boolean).join("")}`;

/** Audit files that collect to the same three findings (the proposals: F1 fix, F2 fix, F3 backlog). */
const AUDITS = {
  "audit/review-security.md": `VERDICT: FINDINGS\n\n${CHECKED}\n## CHANGES\n- src/a.js:12 – no check of x → add a check\n`,
  "audit/review-ux.md": SKIP_UI,
  "audit/review-ui.md": SKIP_UI,
  "audit/review-code.md": `VERDICT: FINDINGS\n\n${CHECKED}\n## Polish\n- src/b.js:3 – long name → shorten it\n`,
  "audit/review-architecture.md": `VERDICT: FINDINGS\n\n${CHECKED}\n## Follow-ups\n- Errors are swallowed → log them\n`,
};

/** A review job with findings.md (decisions d) and the audit files, held for the findings check.
 *  @param {(string|null)[]} d */
async function held(d) {
  const s = await reviewRepo();
  writeFiles(s.jobDir, { ...AUDITS, "findings.md": findingsMd(d) });
  assert.equal(await main(["hold", s.id, "findings", "check"], s.ctx()), 0);
  return s;
}

/** A review job whose findings check was approved with the decisions d. @param {(string|null)[]} d */
async function approved(d) {
  const s = await held(d);
  const r = await run(s, "approve", s.id);
  assert.equal(r.code, 0, r.err);
  return s;
}

const findingsText = (/** @type {{jobDir: string}} */ s) => readFileSync(join(s.jobDir, "findings.md"), "utf8");

// AC1 – approve stores the approved fix ids

test("AC1: approve at the findings check stores approvedFix in id order, stage audit, and sends exactly go", async () => {
  const s = await held(["fix", "drop", "fix"]);
  const r = await run(s, "approve", s.id);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json, { go: true, merging: null, approvedFix: ["F1", "F3"] });
  const job = s.board().jobs[0];
  assert.deepEqual([job.approvedFix, job.stage, job.waitingFor], [["F1", "F3"], "audit", null]);
  assert.deepEqual(sends(r.c), [["send", "lead-mr001", "go"]]);
});

test("AC1: approve without a fix finding stores approvedFix: []", async () => {
  const s = await approved(["backlog", "drop", null]);
  assert.deepEqual(s.board().jobs[0].approvedFix, []);
});

test("AC1: approve with an invalid decision is exit 3 and stores no approvedFix", async () => {
  const s = await held(["fix", "maybe", null]);
  const r = await run(s, "approve", s.id);
  assert.equal(r.code, 3);
  assert.equal("approvedFix" in s.board().jobs[0], false);
  assert.deepEqual(sends(r.c), []);
});

// AC2 – factory findings is locked after the findings check

test("AC2: after the findings check a decision and a recollect are refused and findings.md stays as it was", async () => {
  const s = await approved(["fix", "drop", "backlog"]);
  const before = findingsText(s);
  let r = await run(s, "findings", s.id, "F1=drop");
  assert.equal(r.code, 3);
  assert.equal(r.err, LOCKED("F1"));
  assert.equal(findingsText(s), before);
  writeFiles(s.jobDir, { "audit/review-code.md": `VERDICT: FINDINGS\n\n${CHECKED}\n## CHANGES\n- src/c.js:1 – new → fix it\n` });
  r = await run(s, "findings", s.id);
  assert.equal(r.code, 3);
  assert.equal(r.err, LOCKED("F1"));
  assert.equal(findingsText(s), before);
});

test("AC2: with approvedFix: [] the refusal says none", async () => {
  const s = await approved(["backlog", "drop", null]);
  const r = await run(s, "findings", s.id, "F2=fix");
  assert.equal(r.code, 3);
  assert.equal(r.err, LOCKED("none"));
});

test("AC2: held for the findings check again, a decision can change", async () => {
  const s = await approved(["fix", "drop", "backlog"]);
  assert.equal(await main(["hold", s.id, "findings", "check"], s.ctx()), 0);
  const r = await run(s, "findings", s.id, "F1=drop");
  assert.equal(r.code, 0, r.err);
  assert.equal(findingsText(s), findingsMd(["drop", "drop", "backlog"]));
});

test("AC2: before the findings check (no approvedFix) recollect and decisions work as before", async () => {
  const s = await reviewRepo();
  writeFiles(s.jobDir, AUDITS);
  assert.equal(s.board().jobs[0].stage, "spec");
  let r = await run(s, "findings", s.id);
  assert.equal(r.code, 0, r.err);
  r = await run(s, "findings", s.id, "F1=backlog");
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.findings[0].decision, "backlog");
});

// AC3 – audit again unlocks the recollect

test("AC3: a rework at the findings check removes approvedFix and a recollect works again", async () => {
  const s = await approved(["fix", "drop", "backlog"]);
  assert.equal(await main(["hold", s.id, "findings", "check"], s.ctx()), 0);
  writeFiles(s.jobDir, { "rework-1.md": "- security: look at src/b.js again\n" });
  const r = await run(s, "rework", s.id, join(s.jobDir, "rework-1.md"));
  assert.equal(r.code, 0, r.err);
  const job = s.board().jobs[0];
  assert.equal("approvedFix" in job, false);
  assert.equal(job.stage, "audit");
  assert.deepEqual(sends(r.c), [["send", "lead-mr001", "audit again – details in JOB/rework-1.md"]]);
  assert.equal((await run(s, "findings", s.id)).code, 0);
});

// AC4 – rework sets decisions

/** A job approved with F1 fix, F2 backlog, F3 fix, held with escalate, and rework-1.md. */
async function escalated() {
  const s = await approved(["fix", "backlog", "fix"]);
  assert.deepEqual(s.board().jobs[0].approvedFix, ["F1", "F3"]);
  assert.equal(await main(["hold", s.id, "escalate"], s.ctx()), 0);
  writeFiles(s.jobDir, { "rework-1.md": "- F3 goes to the backlog, F2 is fixed here\n" });
  return s;
}

test("AC4: rework with decisions writes findings.md, updates approvedFix and sends the rework", async () => {
  const s = await escalated();
  const r = await run(s, "rework", s.id, join(s.jobDir, "rework-1.md"), "F3=backlog", "F2=fix");
  assert.equal(r.code, 0, r.err);
  assert.equal(findingsText(s), findingsMd(["fix", "fix", "backlog"]));
  const job = s.board().jobs[0];
  assert.deepEqual([job.approvedFix, job.stage, job.waitingFor], [["F1", "F2"], "review", null]);
  assert.deepEqual(sends(r.c), [["send", "lead-mr001", "rework – details in JOB/rework-1.md"]]);
  assert.deepEqual(r.json.set, { F3: "backlog", F2: "fix" });
  assert.equal(r.json.file, "JOB/rework-1.md");
});

test("AC4: the text names the decisions it set first", async () => {
  const s = await escalated();
  const c = s.ctx();
  assert.equal(await main(["rework", s.id, join(s.jobDir, "rework-1.md"), "F1=drop"], c), 0);
  const lines = c.output.join("\n").split("\n");
  assert.equal(lines[0], `set F1=drop in ${join(s.jobDir, "findings.md")}`);
  assert.equal(lines[1], "001-audit: back to review, sent rework – details in JOB/rework-1.md");
  assert.deepEqual(s.board().jobs[0].approvedFix, ["F3"]);
});

test("AC4: an unknown id or decision is exit 3, lists each, and changes nothing", async () => {
  const s = await escalated();
  const before = [findingsText(s), readFileSync(join(s.repo, "factory/board.json"), "utf8")];
  const r = await run(s, "rework", s.id, join(s.jobDir, "rework-1.md"), "F9=backlog", "F3=maybe");
  assert.equal(r.code, 3);
  assert.equal(r.err, `F9: no such finding in ${join(s.jobDir, "findings.md")}\nF3=maybe: a decision is fix, backlog or drop`);
  assert.deepEqual([findingsText(s), readFileSync(join(s.repo, "factory/board.json"), "utf8")], before);
  assert.deepEqual(sends(r.c), []);
});

test("AC4: decisions on a job that is not a review job, or with --design, are exit 2 and change nothing", async () => {
  const s = await reviewRepo({ review: null, feature: "export" });
  assert.equal(await main(["job", "new", "export"], s.ctx()), 0);
  setManager(s.repo);
  assert.equal(await main(["job", "start", "001-export"], s.ctx()), 0);
  writeFiles(s.repo, { "note.md": "- x\n" });
  const before = readFileSync(join(s.repo, "factory/board.json"), "utf8");
  let r = await run(s, "rework", "001-export", "note.md", "F1=backlog");
  assert.equal(r.code, 2);
  assert.equal(r.err, "F<n>=<decision> only works for a review job");
  assert.equal(readFileSync(join(s.repo, "factory/board.json"), "utf8"), before);
  assert.deepEqual(sends(r.c), []);

  const t = await escalated();
  r = await run(t, "rework", t.id, join(t.jobDir, "rework-1.md"), "F1=backlog", "--design", "none");
  assert.equal(r.code, 2);
  assert.equal(r.err, "F<n>=<decision> only works for a review job");
  assert.deepEqual(t.board().jobs[0].approvedFix, ["F1", "F3"]);
});

test("AC4: an argument that is not F<n>=<decision> is exit 2 with the usage", async () => {
  const s = await escalated();
  const r = await run(s, "rework", s.id, "note.md", "F1");
  assert.equal(r.code, 2);
  assert.equal(r.err, '"F1" is not F<n>=<decision>\nusage: factory rework <job> <note-file> [F<n>=fix|backlog|drop …] [--design <v|none> | --again] [--night "<why>" | --human]');
});

test("AC4: decisions in the findings check are written and approvedFix is removed", async () => {
  const s = await held(["fix", "fix", "backlog"]);
  writeFiles(s.jobDir, { "rework-1.md": "- drop F2\n" });
  const r = await run(s, "rework", s.id, join(s.jobDir, "rework-1.md"), "F2=drop");
  assert.equal(r.code, 0, r.err);
  assert.equal(findingsText(s), findingsMd(["fix", "drop", "backlog"]));
  assert.equal("approvedFix" in s.board().jobs[0], false);
  assert.deepEqual(sends(r.c), [["send", "lead-mr001", "audit again – details in JOB/rework-1.md"]]);
});

test("AC4: a rework with decisions on a job without approvedFix leaves it absent", async () => {
  const s = await reviewRepo();
  writeFiles(s.jobDir, { "findings.md": findingsMd(["fix", "backlog", null]), "rework-1.md": "- x\n" });
  const r = await run(s, "rework", s.id, join(s.jobDir, "rework-1.md"), "F2=fix");
  assert.equal(r.code, 0, r.err);
  assert.equal("approvedFix" in s.board().jobs[0], false);
  assert.equal(findingsText(s), findingsMd(["fix", "fix", null]));
});

// AC5, AC6 – the gate

const SPOT = "## Spot check\n- AC1: removed the check, the test failed\n";
/** Round 1 files: every reviewer PASS (ui SKIPPED), security and code close F1; `over` replaces a file.
 *  @param {Record<string, string>} [over] */
const round1 = (over = {}) => Object.fromEntries(Object.entries({
  security: "VERDICT: PASS\n\n## Findings\n- F1 closed – checked src/a.js:12\n",
  ux: "VERDICT: PASS\n",
  ui: SKIP_UI,
  code: `VERDICT: PASS\n\n${SPOT}\n## Findings\n- F1 closed – fixed in src/a.js\n`,
  architecture: "VERDICT: PASS\n",
  ...over }).map(([k, v]) => [`round-1/review-${k}.md`, v]));

/** A review job with findings.md (decisions d) and approvedFix on the board, a fix commit, a
 *  green check at HEAD, follow-ups.md and round 1. `approvedFix` undefined: the field is removed.
 *  @param {(string|null)[]} d @param {string[]|undefined} approvedFix @param {{commit?: boolean}} [opts] */
async function gateReady(d, approvedFix, { commit: withCommit = true } = {}) {
  const s = await reviewRepo();
  writeFiles(s.jobDir, { "findings.md": findingsMd(d), "status/lead.json": JSON.stringify({ size: "M" }) });
  s.setBoard((b) => { if (approvedFix === undefined) delete b.jobs[0].approvedFix; else b.jobs[0].approvedFix = approvedFix; });
  if (withCommit) {
    commit(s.jobWt, { "src/a.js": "fixed\n" });
    assert.equal(await main(["check", s.id], s.ctx()), 0);
    writeFiles(s.jobDir, round1());
    setPicks(s.repo, s.id, 1, ["security", "ux", "code", "architecture"]);
  }
  writeFiles(s.jobDir, { "follow-ups.md": "None.\n" });
  return s;
}

const decisionText = (/** @type {{jobDir: string}} */ s) => readFileSync(join(s.jobDir, "decision.md"), "utf8");

test("AC5: a fix finding set to drop by hand escalates with decision.md, nothing else checked", async () => {
  const s = await gateReady(["fix", "backlog", "drop"], ["F1", "F3"]);
  const r = await run(s, "gate", s.id);
  assert.equal(r.code, 3);
  assert.deepEqual(r.json, { ok: false, escalate: true, problems: ["F3 was approved as fix at the findings check and is now drop"] });
  assert.equal(decisionText(s), "VERDICT: ESCALATE\n\n"
    + "Gate (size M): findings.md no longer matches the fix findings the human approved at the findings check (approved: F1, F3):\n"
    + "- F3 was approved as fix at the findings check and is now drop\n\n"
    + "The human decides: factory rework 001-audit <note-file> F<n>=fix|backlog|drop.\n");
  const c = s.ctx();
  assert.equal(await main(["gate", s.id], c), 3);
  assert.deepEqual(c.output.join("\n").split("\n"), [
    "gate: ESCALATE – findings.md does not match the fix findings approved at the findings check; decision.md written",
    "  - F3 was approved as fix at the findings check and is now drop"]);
});

test("AC5: a fix finding gone from findings.md escalates", async () => {
  const s = await gateReady(["fix", "backlog", null], ["F1", "F3"]);
  const r = await run(s, "gate", s.id);
  assert.equal(r.code, 3);
  assert.deepEqual(r.json.problems, ["F3 was approved as fix at the findings check and is gone from findings.md"]);
  assert.match(decisionText(s), /^VERDICT: ESCALATE\n/);
});

test("AC5: no commit and the only fix finding set to backlog escalates instead of the audit-only approve", async () => {
  const s = await gateReady(["backlog", "drop", null], ["F1"], { commit: false });
  const c = s.ctx();
  assert.equal(await main(["gate", s.id], c), 3);
  assert.match(c.output.join("\n"), /^gate: ESCALATE – /);
  assert.ok(decisionText(s).includes("\n- F1 was approved as fix at the findings check and is now backlog\n"), decisionText(s));
});

test("AC5: a fix finding that was not approved escalates", async () => {
  const s = await gateReady(["fix", "fix", null], ["F1"]);
  const r = await run(s, "gate", s.id);
  assert.equal(r.code, 3);
  assert.deepEqual(r.json.problems, ["F2 is fix in findings.md but was not approved as fix at the findings check"]);
});

test("AC5: a review job without approvedFix escalates", async () => {
  const s = await gateReady(["fix", null, null], undefined);
  const r = await run(s, "gate", s.id);
  assert.equal(r.code, 3);
  assert.deepEqual(r.json.problems, [
    "the board has no approved fix findings for 001-audit (approvedFix): the findings check was never approved with factory approve"]);
  assert.ok(decisionText(s).includes("(approved: none):\n"), decisionText(s));
});

test("AC5: approvedFix equal to the fix findings: the gate approves as before", async () => {
  let s = await gateReady(["fix", "backlog", "drop"], ["F1"]);
  let r = await run(s, "gate", s.id);
  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.match(decisionText(s), /^VERDICT: APPROVE\n[\s\S]*; fix findings closed: F1\.\n$/);
  s = await gateReady(["backlog", "drop", null], [], { commit: false });
  r = await run(s, "gate", s.id);
  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.auditOnly, true);
});

test("AC5: findings.md missing with approvedFix: [] stays the findings.md missing problem", async () => {
  const s = await gateReady(["backlog", null, null], [], { commit: false });
  rmSync(join(s.jobDir, "findings.md"));
  const r = await run(s, "gate", s.id);
  assert.equal(r.code, 3);
  assert.deepEqual(r.json.problems, ["findings.md missing: factory findings 001-audit"]);
  assert.equal(existsSync(join(s.jobDir, "decision.md")), false);
});

test("AC6: the gate refuses a security fix finding closed only by code while security reviewed the round", async () => {
  const s = await gateReady(["fix", "backlog", null], ["F1"]);
  writeFiles(s.jobDir, round1({ security: "VERDICT: PASS\n" }));
  let r = await run(s, "gate", s.id);
  assert.equal(r.code, 3);
  assert.deepEqual(r.json.problems, ["round-1: F1 is closed only by code: a reviewer of its lanes (security) must confirm it "
    + "– rerun security with the fix findings line"]);
  // A hand-made SKIPPED security with picks that leave it out does not let code close F1: the
  // diff at HEAD touches src/, so the gate's recheck asks for a round with security.
  writeFiles(s.jobDir, round1({ security: "VERDICT: SKIPPED – not configured in factory/project.json\n" }));
  setPicks(s.repo, s.id, 1, ["ux", "code", "architecture"]);
  r = await run(s, "gate", s.id);
  assert.equal(r.code, 3);
  assert.deepEqual(r.json.problems, [`round-1: the diff at HEAD needs security, which factory reviewers did not pick for round 1: `
    + `run factory reviewers ${s.id} 2 and the reviewers it picks`]);
});
