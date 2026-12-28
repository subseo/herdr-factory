import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { FINDINGS_CHECK, approvalDrift, backlogItem, closingCheck, closingItems, collectFindings, decisionProblem, findingsLockBusy,
  findingsLocked, fixIds, formatFindings, invalidDecisions, isBacklogItem, namedInSpec, parseDecisionArgs, parseFindings, proposal,
  setDecisions, setSummary, withApproved } from "../src/findings.js";
import { leadingFile } from "../src/review-files.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { makeRepo, writeFiles } from "./helpers/git-repo.js";
import { CONFIG, lastJson } from "./helpers/job-setup.js";

const SKIP_UI = "VERDICT: SKIPPED – no changed file matches ui/**\n";
const CHECKED = "## Checked\n- src – read every file\n";

/** A queued job 001-audit with review targets on the board (or none with `review: null`). */
async function reviewJob(/** @type {string[]|null} */ review = ["src"]) {
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify(CONFIG), "src/a.js": "a\n" });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const ctx = () => fakeCtx({ cwd: repo, home });
  await main(["job", "new", "audit"], ctx());
  const boardFile = join(repo, "factory/board.json");
  const board = JSON.parse(readFileSync(boardFile, "utf8"));
  board.jobs[0].review = review;
  writeFileSync(boardFile, JSON.stringify(board, null, 2));
  const jobDir = join(repo, "factory/jobs/001-audit");
  /** @param {...string} args */
  const run = async (...args) => {
    const c = ctx();
    const code = await main(["findings", "001-audit", ...args, "--json"], c);
    return { code, json: lastJson(c), c };
  };
  const findings = () => readFileSync(join(jobDir, "findings.md"), "utf8");
  return { repo, jobDir, run, findings };
}

/** Audit files for every lane: the given ones, CLEAN for the rest of security/code/architecture, SKIPPED ux/ui. */
function audits(/** @type {string} */ jobDir, /** @type {Record<string,string>} */ files) {
  writeFiles(jobDir, {
    "audit/review-security.md": `VERDICT: CLEAN\n\nRead src.\n\n${CHECKED}`,
    "audit/review-ux.md": SKIP_UI,
    "audit/review-ui.md": SKIP_UI,
    "audit/review-code.md": `VERDICT: CLEAN\n\nRead src.\n\n${CHECKED}`,
    "audit/review-architecture.md": `VERDICT: CLEAN\n\nRead src.\n\n${CHECKED}`,
    ...Object.fromEntries(Object.entries(files).map(([k, v]) => [`audit/review-${k}.md`, v])),
  });
}

const THREE = `# Findings – 001-audit

Target: src
Lanes: code · skipped: ux (x)

## F1 – src/a.js:1
Severity: changes · Lanes: code · Decision: backlog
one → fix one

## F2 – src/b.js:2
Severity: polish · Lanes: code · Decision: backlog
two → fix two

## F3 – (no file)
Severity: follow-up · Lanes: code · Decision: backlog
three → fix three
`;

test("leadingFile splits the leading file with its line from the rest", () => {
  assert.deepEqual(leadingFile("src/a.js:12 – no check of x → add a check"),
    { where: "src/a.js:12", file: "src/a.js", rest: "no check of x → add a check" });
  assert.deepEqual(leadingFile("`src/a.js:3-5`: dup → merge"), { where: "src/a.js:3-5", file: "src/a.js", rest: "dup → merge" });
  assert.deepEqual(leadingFile("Errors are swallowed → log them"), { where: "", file: "", rest: "Errors are swallowed → log them" });
});

test("AC5: both lanes' item is one finding with the higher severity, lanes in reviewers order", async () => {
  const s = await reviewJob();
  writeFiles(s.jobDir, {
    "audit/review-code.md": `VERDICT: FINDINGS\n\nRead src.\n\n${CHECKED}\n## CHANGES\n- src/a.js:12 – no check of x → add a check\n\n## Polish\nNone.\n\n## Follow-ups\nNone.\n`,
    "audit/review-security.md": `VERDICT: FINDINGS\n\nRead src.\n\n${CHECKED}\n## Follow-ups\n- src/a.js:12 – no check of x → add a check\n`,
    "audit/review-architecture.md": `VERDICT: CLEAN\n\nRead src.\n\n${CHECKED}`,
    "audit/review-ux.md": SKIP_UI,
    "audit/review-ui.md": SKIP_UI,
  });
  const r = await s.run();
  assert.equal(r.code, 0);
  assert.equal(s.findings(), [
    "# Findings – 001-audit",
    "",
    "Target: src",
    "Lanes: security, code, architecture · skipped: ux (no changed file matches ui/**), ui (no changed file matches ui/**)",
    "",
    "## F1 – src/a.js:12",
    "Severity: changes · Lanes: security, code · Decision: fix",
    "no check of x → add a check",
    ""].join("\n"));
  assert.equal(r.json.file, join(s.jobDir, "findings.md"));
  assert.deepEqual(r.json.picked, ["security", "code", "architecture"]);
  assert.deepEqual(r.json.skipped, [{ key: "ux", why: "no changed file matches ui/**" }, { key: "ui", why: "no changed file matches ui/**" }]);
  assert.equal(r.json.findings.length, 1);
  // Text output (without --json) names the count and one line per finding.
  const t = fakeCtx({ cwd: s.repo, home: s.repo });
  await main(["findings", "001-audit"], t);
  assert.match(t.output.join("\n"), /^1 findings in .*findings\.md\nF1 {2}changes {2}security, code {2}src\/a\.js:12 – no check of x → add a check {2}\[fix\]$/);
});

test("AC1, AC5: ids follow lane by lane, section by section; fix proposed for changes and polish, backlog for follow-ups", async () => {
  const s = await reviewJob();
  audits(s.jobDir, {
    security: `VERDICT: FINDINGS\n\n${CHECKED}\n## Follow-ups\n- Errors are swallowed → log them\n`,
    code: `VERDICT: FINDINGS\n\n${CHECKED}\n## CHANGES\n- src/a.js:1 – one → fix one\n\n## Polish\n- src/b.js:2 – two → fix two\n\n## Follow-ups\n- src/c.js – three → fix three\n`,
  });
  const r = await s.run();
  assert.equal(r.code, 0);
  const f = parseFindings(s.findings());
  assert.deepEqual(f.map((x) => [x.n, x.where, x.severity, x.lanes, x.decision]), [
    [1, "(no file)", "follow-up", ["security"], "backlog"],
    [2, "src/a.js:1", "changes", ["code"], "fix"],
    [3, "src/b.js:2", "polish", ["code"], "fix"],
    [4, "src/c.js", "follow-up", ["code"], "backlog"],
  ]);
  const t = fakeCtx({ cwd: s.repo, home: s.repo });
  assert.equal(await main(["findings", "001-audit"], t), 0);
  const f2 = t.output.join("\n").split("\n").find((l) => l.startsWith("F2 "));
  assert.ok(f2?.endsWith("[fix]"), f2);
  assert.match(s.findings(), /\n## F1 – \(no file\)\nSeverity: follow-up · Lanes: security · Decision: backlog\nErrors are swallowed → log them\n\n## F2 – /);
});

test("AC5: every audit CLEAN or SKIPPED: None. below the Lanes line, 0 findings", async () => {
  const s = await reviewJob();
  audits(s.jobDir, {});
  const t = fakeCtx({ cwd: s.repo, home: s.repo });
  assert.equal(await main(["findings", "001-audit"], t), 0);
  assert.equal(s.findings(), "# Findings – 001-audit\n\nTarget: src\nLanes: security, code, architecture · skipped: ux (no changed file matches ui/**), ui (no changed file matches ui/**)\n\nNone.\n");
  assert.match(t.output.join("\n"), /^0 findings in /);
});

test("AC5: a rerun keeps ids and decisions of findings still reported, removes the rest, numbers new ones above", async () => {
  const s = await reviewJob();
  audits(s.jobDir, { code: `VERDICT: FINDINGS\n\n${CHECKED}\n## CHANGES\n- src/a.js:12 – no check of the input x → add a check\n- src/b.js:3 – loop never ends → add a limit\n` });
  await s.run();
  assert.equal((await s.run("F1=drop")).code, 0);
  audits(s.jobDir, { code: `VERDICT: FINDINGS\n\n${CHECKED}\n## CHANGES\n- src/d.js:1 – new thing → fix it\n- src/a.js:14 – no check of the input x → add a check here\n` });
  assert.equal((await s.run()).code, 0);
  const f = parseFindings(s.findings());
  assert.deepEqual(f.map((x) => [x.n, x.where, x.decision]), [[1, "src/a.js:14", "drop"], [3, "src/d.js:1", "fix"]]);
});

test("AC5: a missing audit file, a wrong verdict or no ## Checked: exit 3 naming the file, nothing written", async () => {
  const s = await reviewJob();
  const cases = {
    ux: null,
    code: "VERDICT: PASS\n\n## Checked\n- src – read\n",
    security: "Read src.\n\n## Checked\n- src – read\n",
    architecture: "VERDICT: CLEAN\n\nRead src.\n",
  };
  for (const [key, text] of Object.entries(cases)) {
    audits(s.jobDir, text === null ? {} : { [key]: text });
    if (text === null) rmSync(join(s.jobDir, `audit/review-${key}.md`));
    const r = await s.run();
    assert.equal(r.code, 3, key);
    assert.match(r.json.error, new RegExp(`audit/review-${key}\\.md`), key);
    assert.equal(existsSync(join(s.jobDir, "findings.md")), false, key);
  }
  audits(s.jobDir, { code: `VERDICT: FINDINGS\n\nRead.\n\n## Checked\nNone.\n\n## CHANGES\n- a.js – x → y\n` });
  const r = await s.run();
  assert.equal(r.code, 3);
  assert.match(r.json.error, /audit\/review-code\.md/);
});

test("AC5: no audit folder, or not a review job: exit 3", async () => {
  const s = await reviewJob();
  const r = await s.run();
  assert.equal(r.code, 3);
  assert.equal(r.json.error, "no audit yet: factory reviewers 001-audit audit");
  for (const review of [null, []]) {
    const n = await reviewJob(review);
    audits(n.jobDir, {});
    const x = await n.run();
    assert.equal(x.code, 3);
    assert.match(x.json.error, /not a review job/);
    assert.equal(existsSync(join(n.jobDir, "findings.md")), false);
  }
});

test("AC6: setting decisions changes only the Decision values", async () => {
  const s = await reviewJob();
  writeFiles(s.jobDir, { "findings.md": THREE });
  const r = await s.run("F2=drop", "F3=backlog");
  assert.equal(r.code, 0);
  assert.equal(s.findings(), THREE.replace("Severity: polish · Lanes: code · Decision: backlog", "Severity: polish · Lanes: code · Decision: drop"));
  assert.deepEqual(parseFindings(s.findings()).map((f) => f.decision), ["backlog", "drop", "backlog"]);
});

test("AC6: an unknown id or a wrong decision changes nothing, also next to a valid one", async () => {
  const s = await reviewJob();
  writeFiles(s.jobDir, { "findings.md": THREE });
  let r = await s.run("F9=drop");
  assert.equal(r.code, 3);
  assert.match(r.json.error, /F9/);
  r = await s.run("F1=drop", "F2=later");
  assert.equal(r.code, 3);
  assert.match(r.json.error, /F2=later: a decision is fix, backlog or drop/);
  assert.equal(s.findings(), THREE);
});

test("AC6: a malformed argument is exit 2; no findings.md is exit 3", async () => {
  const s = await reviewJob();
  writeFiles(s.jobDir, { "findings.md": THREE });
  const bad = fakeCtx({ cwd: s.repo, home: s.repo });
  assert.equal(await main(["findings", "001-audit", "F2:drop"], bad), 2);
  assert.match(bad.errors.join(""), /usage: factory findings <job> \[F<n>=fix\|backlog\|drop …\]/);
  assert.equal(s.findings(), THREE);
  const n = await reviewJob();
  const r = await n.run("F1=drop");
  assert.equal(r.code, 3);
  assert.equal(r.json.error, "no findings.md yet: factory findings 001-audit");
});

test("collectFindings, formatFindings and parseFindings agree", () => {
  const audit = (/** @type {string} */ v, /** @type {string} */ body = "") => `VERDICT: ${v}\n\n${CHECKED}\n${body}`;
  const r = collectFindings([
    { key: "security", text: audit("CLEAN") },
    { key: "ux", text: SKIP_UI },
    { key: "ui", text: SKIP_UI },
    { key: "code", text: audit("FINDINGS", "## Polish\n- `src/a.js:3` – dup\n  over two lines → merge\n") },
    { key: "architecture", text: audit("FINDINGS", "## CHANGES\n- src/a.js:3 – dup over two lines → merge\n") },
  ], []);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.findings, [{ n: 1, where: "src/a.js:3", severity: "changes", lanes: ["code", "architecture"],
    decision: "fix", text: "dup over two lines → merge" }]);
  const md = formatFindings({ job: "001-audit", targets: ["A^..A", "src"], picked: r.picked, skipped: r.skipped, findings: r.findings });
  assert.match(md, /^Target: A\^\.\.A, src$/m);
  assert.deepEqual(parseFindings(md), r.findings);
});

test("decisionProblem and backlogItem", () => {
  assert.equal(decisionProblem("backlog"), null);
  assert.equal(decisionProblem("drop"), null);
  assert.equal(decisionProblem("fix"), null);
  assert.equal(decisionProblem("later"), "a decision is fix, backlog or drop");
  assert.equal(decisionProblem(""), "a decision is fix, backlog or drop");
  assert.deepEqual(["changes", "polish", "follow-up"].map(proposal), ["fix", "fix", "backlog"]);
  const f = { n: 1, where: "src/a.js:12", severity: "changes", lanes: ["security", "code"], decision: "backlog", text: "no check of x → add a check" };
  assert.equal(backlogItem(f), "F1 src/a.js:12 – no check of x → add a check (finding F1, security, code audit)");
});

test("invalidDecisions lists every finding without fix, backlog or drop, with its value", () => {
  const f = (/** @type {number} */ n, /** @type {string} */ decision) =>
    ({ n, where: "src/a.js", severity: "changes", lanes: ["code"], decision, text: "x → y" });
  assert.deepEqual(invalidDecisions([f(1, "drop"), f(2, "later"), f(3, "fix"), f(4, "backlog"), f(5, "")]),
    ["F2 (later)", "F5 (no decision)"]);
  assert.deepEqual(invalidDecisions([]), []);
});

test("isBacklogItem knows the lines backlogItem writes", () => {
  const f = { n: 3, where: "(no file)", severity: "follow-up", lanes: ["security", "code"], decision: "backlog", text: "Errors (all) are swallowed → log them" };
  assert.equal(isBacklogItem(backlogItem(f)), true);
  assert.equal(isBacklogItem("api.rs – retries → add backoff (review-code, round 1)"), false);
  assert.equal(isBacklogItem("db.rs – the finding F1 audit → later"), false);
});

// AC1 – fix is a decision and the proposal for changes and polish

test("AC1: a merged finding's proposal follows its merged severity", async () => {
  const s = await reviewJob();
  audits(s.jobDir, {
    code: `VERDICT: FINDINGS\n\n${CHECKED}\n## Polish\n- src/a.js:3 – dup → merge\n`,
    security: `VERDICT: FINDINGS\n\n${CHECKED}\n## Follow-ups\n- src/a.js:3 – dup → merge\n`,
  });
  assert.equal((await s.run()).code, 0);
  assert.deepEqual(parseFindings(s.findings()).map((x) => [x.n, x.severity, x.lanes, x.decision]),
    [[1, "polish", ["security", "code"], "fix"]]);
});

test("AC1: a rerun keeps a changes finding set to backlog; a new CHANGES item gets the next id with fix", async () => {
  const s = await reviewJob();
  audits(s.jobDir, { code: `VERDICT: FINDINGS\n\n${CHECKED}\n## CHANGES\n- src/a.js:1 – one → fix one\n` });
  assert.equal((await s.run()).code, 0);
  assert.equal((await s.run("F1=backlog")).code, 0);
  audits(s.jobDir, { code: `VERDICT: FINDINGS\n\n${CHECKED}\n## CHANGES\n- src/a.js:1 – one → fix one\n- src/e.js:5 – five → fix five\n` });
  assert.equal((await s.run()).code, 0);
  assert.deepEqual(parseFindings(s.findings()).map((x) => [x.n, x.where, x.decision]),
    [[1, "src/a.js:1", "backlog"], [2, "src/e.js:5", "fix"]]);
});

test("AC1: F3=fix is accepted and changes only that Decision value; F2=later is exit 3 and changes nothing", async () => {
  const s = await reviewJob();
  writeFiles(s.jobDir, { "findings.md": THREE });
  let r = await s.run("F3=fix");
  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(s.findings(), THREE.replace("Severity: follow-up · Lanes: code · Decision: backlog", "Severity: follow-up · Lanes: code · Decision: fix"));
  assert.deepEqual(r.json.set, { F3: "fix" });
  const after = s.findings();
  r = await s.run("F2=later");
  assert.equal(r.code, 3);
  assert.equal(r.json.error, "F2=later: a decision is fix, backlog or drop");
  assert.equal(s.findings(), after);
});

test("namedInSpec finds F<n> only inside a bracket, also next to other ids", () => {
  const ids = (/** @type {string} */ t) => [...namedInSpec(t)].sort((a, b) => a - b);
  assert.deepEqual(ids("AC1 [unit] x (F1)\nsee F2 and (F12)"), [1, 12]);
  assert.deepEqual(ids("AC1 (F1, F3)\nAC2 (CAP-AC7, F2)"), [1, 2, 3]);
  assert.deepEqual(ids("F1 F2 [F3] (AF4) (F5x) (xF6)"), []);
  assert.deepEqual(ids("((F7)) (a (F8) b)"), [7, 8]);
  assert.deepEqual(ids(""), []);
});

test("closingItems reads closed and open items of ## Findings only", () => {
  const review = "VERDICT: PASS\n\n## Findings\n- F1 closed – src/a.js:12 checks x now\n- F2 Open: the long name\n  is still in ui/y.css\n"
    + "- F3 CLOSED - done\n- F4 closed\n- a note\n- F5 fixed – x\n\n## Follow-ups\n- F6 closed – here\n";
  assert.deepEqual(closingItems(review), [
    { n: 1, state: "closed", text: "src/a.js:12 checks x now" },
    { n: 2, state: "open", text: "the long name is still in ui/y.css" },
    { n: 3, state: "closed", text: "done" },
    { n: 4, state: "closed", text: "" },
  ]);
  assert.deepEqual(closingItems("VERDICT: PASS\n"), []);
});

test("closingCheck: closed needs a closed item and no open item in the given round", () => {
  const f = (/** @type {number} */ n, /** @type {string} */ decision, /** @type {string[]} */ lanes) =>
    ({ n, where: "src/a.js", severity: "changes", lanes, decision, text: "x → y" });
  const findings = [f(1, "fix", ["security", "code"]), f(2, "fix", ["ux"]), f(3, "backlog", ["ui"]), f(4, "fix", ["ui", "code"])];
  const reviews = [
    { key: "security", text: "VERDICT: PASS\n\n## Findings\n- F1 closed – ok\n- F4 open – still there\n" },
    { key: "ux", text: null },
    { key: "ui", text: "VERDICT: SKIPPED – x\n" },
    { key: "code", text: "VERDICT: PASS\n\n## Findings\n- F1 closed – ok\n- F4 closed – ok\n- F4 open – also here\n- F3 closed – x\n" },
    { key: "architecture", text: "VERDICT: PASS\n" },
  ];
  assert.deepEqual(closingCheck(findings, reviews, 2), {
    closed: ["F1"],
    problems: [
      'round-2: F2 is not confirmed closed (no "- F2 closed – …" line under ## Findings): rerun the code reviewer and the reviewers of its lanes (ux)',
      "round-2: F4 is open in review-security.md: still there",
      "round-2: F4 is open in review-code.md: also here",
    ],
  });
  assert.deepEqual(closingCheck([f(1, "backlog", ["code"])], reviews, 1), { closed: [], problems: [] });
});

// Job 021 (Lock approved fix findings)

/** A finding for the pure helpers. @param {number} n @param {string} decision @param {string[]} [lanes] */
const fd = (n, decision, lanes = ["code"]) => ({ n, where: "src/a.js", severity: "changes", lanes, decision, text: "x → y" });

test("AC6 (021): a fix finding closed only by another lane is not closed while one of its lanes reviewed the round", () => {
  const review = (/** @type {Record<string, string|null>} */ over) => ["security", "ux", "ui", "code", "architecture"]
    .map((key) => ({ key, text: key in over ? over[key] : "VERDICT: PASS\n" }));
  const F1 = [fd(1, "fix", ["security"])];
  const byCode = { code: "VERDICT: PASS\n\n## Findings\n- F1 closed – fixed in src/a.js\n" };
  assert.deepEqual(closingCheck(F1, review(byCode), 1), { closed: [], problems: [
    "round-1: F1 is closed only by code: a reviewer of its lanes (security) must confirm it – rerun security with the fix findings line"] });
  assert.deepEqual(closingCheck(F1, review({ ...byCode, security: "VERDICT: PASS\n\n## Findings\n- F1 closed – checked\n" }), 1),
    { closed: ["F1"], problems: [] });
  assert.deepEqual(closingCheck(F1, review({ ...byCode, security: "VERDICT: SKIPPED – no reviewer\n" }), 1), { closed: ["F1"], problems: [] });
  assert.deepEqual(closingCheck(F1, review({ ...byCode, security: null }), 1), { closed: ["F1"], problems: [] });

  const F2 = [fd(2, "fix", ["security", "architecture"])];
  const twoOthers = { code: "VERDICT: PASS\n\n## Findings\n- F2 closed – a\n", ux: "VERDICT: PASS\n\n## Findings\n- F2 closed – b\n" };
  assert.deepEqual(closingCheck(F2, review(twoOthers), 3).problems, [
    "round-3: F2 is closed only by ux, code: a reviewer of its lanes (security, architecture) must confirm it – rerun security or architecture with the fix findings line"]);
  assert.deepEqual(closingCheck(F2, review({ ...twoOthers, architecture: "VERDICT: PASS\n\n## Findings\n- F2 closed – c\n" }), 3),
    { closed: ["F2"], problems: [] });
  assert.deepEqual(closingCheck(F2, review({ ...twoOthers, architecture: "VERDICT: SKIPPED – x\n" }), 3).problems, [
    "round-3: F2 is closed only by ux, code: a reviewer of its lanes (security) must confirm it – rerun security with the fix findings line"]);

  const open = { security: "VERDICT: PASS\n\n## Findings\n- F1 closed – ok\n", code: "VERDICT: PASS\n\n## Findings\n- F1 open – not yet\n" };
  assert.deepEqual(closingCheck(F1, review(open), 1), { closed: [], problems: ["round-1: F1 is open in review-code.md: not yet"] });
});

test("fixIds, findingsLocked and FINDINGS_CHECK", () => {
  assert.deepEqual(fixIds([fd(3, "fix"), fd(1, "fix"), fd(2, "drop")]), ["F1", "F3"]);
  assert.deepEqual(fixIds([]), []);
  assert.equal(FINDINGS_CHECK, "findings check");
  const job = (/** @type {object} */ over) => /** @type {import("../src/board.js").Job} */ (/** @type {unknown} */ ({ id: "001-audit", waitingFor: null, ...over }));
  assert.equal(findingsLocked(job({})), false);
  assert.equal(findingsLocked(job({ approvedFix: [] })), true);
  assert.equal(findingsLocked(job({ approvedFix: ["F1"], stage: "audit" })), true);
  assert.equal(findingsLocked(job({ approvedFix: ["F1"], waitingFor: "findings check" })), false);
  assert.equal(findingsLocked(job({ approvedFix: ["F1"], waitingFor: "escalate" })), true);
});

test("parseDecisionArgs reads F<n>=<decision> and refuses anything else with exit 2 and the usage", () => {
  assert.deepEqual(parseDecisionArgs(["F3=backlog", "F12=maybe"], "u"), [{ n: 3, decision: "backlog" }, { n: 12, decision: "maybe" }]);
  assert.deepEqual(parseDecisionArgs([], "u"), []);
  for (const bad of ["F1", "f1=fix", "F1:drop", "x"])
    assert.throws(() => parseDecisionArgs(["F2=fix", bad], "factory x <job>"),
      (/** @type {any} */ e) => e.code === 2 && e.message === `"${bad}" is not F<n>=<decision>\nusage: factory x <job>`);
});

test("setDecisions writes only the Decision values, or nothing with every problem listed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-set-"));
  const file = join(dir, "findings.md");
  await assert.rejects(setDecisions(file, "001-audit", [{ n: 1, decision: "drop" }]),
    (/** @type {any} */ e) => e.code === 3 && e.message === "no findings.md yet: factory findings 001-audit");
  writeFileSync(file, THREE);
  await assert.rejects(setDecisions(file, "001-audit", [{ n: 9, decision: "drop" }, { n: 2, decision: "maybe" }, { n: 1, decision: "fix" }]),
    (/** @type {any} */ e) => e.code === 3 && e.message === `F9: no such finding in ${file}\nF2=maybe: a decision is fix, backlog or drop`
      && e.data.problems.length === 2);
  assert.equal(readFileSync(file, "utf8"), THREE);
  const out = await setDecisions(file, "001-audit", [{ n: 3, decision: "fix" }]);
  assert.equal(readFileSync(file, "utf8"), THREE.replace("Severity: follow-up · Lanes: code · Decision: backlog", "Severity: follow-up · Lanes: code · Decision: fix"));
  assert.deepEqual(out.map((f) => [f.n, f.decision]), parseFindings(readFileSync(file, "utf8")).map((f) => [f.n, f.decision]));
});

test("approvalDrift names every difference between approvedFix and the fix findings", () => {
  const id = "001-audit";
  assert.deepEqual(approvalDrift(id, ["F1", "F3"], [fd(1, "fix"), fd(2, "backlog"), fd(3, "fix")]), []);
  assert.deepEqual(approvalDrift(id, [], [fd(1, "backlog")]), []);
  assert.deepEqual(approvalDrift(id, [], null), []);
  assert.deepEqual(approvalDrift(id, undefined, [fd(1, "fix")]), [
    "the board has no approved fix findings for 001-audit (approvedFix): the findings check was never approved with factory approve"]);
  assert.deepEqual(approvalDrift(id, ["F3", "F1", "F4"], [fd(1, "fix"), fd(2, "fix"), fd(3, "drop"), fd(5, "fix")]), [
    "F3 was approved as fix at the findings check and is now drop",
    "F4 was approved as fix at the findings check and is gone from findings.md",
    "F2 is fix in findings.md but was not approved as fix at the findings check",
    "F5 is fix in findings.md but was not approved as fix at the findings check"]);
  assert.deepEqual(approvalDrift(id, ["F1"], null), ["F1 was approved as fix at the findings check and is gone from findings.md"]);
});

test("withApproved: fix adds the id once, backlog and drop remove it, id order", () => {
  assert.deepEqual(withApproved(["F1", "F3"], [{ n: 3, decision: "backlog" }, { n: 2, decision: "fix" }]), ["F1", "F2"]);
  assert.deepEqual(withApproved(["F2", "F10"], [{ n: 1, decision: "fix" }, { n: 2, decision: "fix" }, { n: 9, decision: "drop" }]),
    ["F1", "F2", "F10"]);
  assert.deepEqual(withApproved(["F1"], [{ n: 1, decision: "drop" }]), []);
  assert.deepEqual(withApproved([], []), []);
});

test("setSummary and findingsLockBusy: the texts factory findings and factory rework share", () => {
  assert.deepEqual(setSummary([{ n: 3, decision: "backlog" }, { n: 2, decision: "fix" }], "/j/findings.md"),
    { set: { F3: "backlog", F2: "fix" }, line: "set F3=backlog, F2=fix in /j/findings.md" });
  assert.equal(findingsLockBusy("/j/findings.md"),
    "/j/findings.md is locked by another factory findings or factory rework (/j/findings.md.lock): run it again in a moment");
});

test("an audit item with a tag of a review round keeps its file", async () => {
  const s = await reviewJob();
  audits(s.jobDir, { code: `VERDICT: FINDINGS\n\n${CHECKED}\n## Follow-ups\n- [later] src/a.js:3 – split it\n- [bug] swallows errors\n` });
  assert.equal((await s.run()).code, 0);
  assert.deepEqual(parseFindings(s.findings()).map((f) => [f.where, f.text]), [["src/a.js:3", "split it"], ["(no file)", "swallows errors"]]);
});
