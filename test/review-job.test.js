// Review jobs end to end through the CLI: job new --review, the lead's message, reviewers audit,
// the findings check in approve/rework, followups, the audit-only gate and merge, status.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { REVIEW_CONFIG, reviewRepo, run, sends, setPicks, useMixed } from "./helpers/job-setup.js";

const CONFIG = REVIEW_CONFIG;
const UI_SKIP = "no changed file matches ui/**";

/** The message of the lead's `hc run` (the argv's last part). @param {{calls: {cmd: string, args: string[]}[]}} c */
const leadMessage = (c) => c.calls.find((x) => x.cmd === "hc" && x.args[0] === "run")?.args.at(-1) ?? "";

// AC1 – factory job new --review

test("AC1: job new --review stores the checked targets on a queued job", async () => {
  const s = await reviewRepo({ review: null });
  const c = s.ctx();
  assert.equal(await main(["job", "new", "--review", `${s.A}^..${s.A}`, "--review", "src", "audit"], c), 0);
  assert.equal(c.output.at(-1), `queued 001-audit (review: ${s.A}^..${s.A}, src)`);
  const job = s.board().jobs[0];
  assert.deepEqual([job.review, job.stage, s.board().queue], [[`${s.A}^..${s.A}`, "src"], "queued", ["001-audit"]]);
});

test("AC1: a single commit is stored as C^..C, --json says the targets", async () => {
  const s = await reviewRepo({ review: null });
  const r = await run(s, "job", "new", "--review", s.A, "audit");
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.review, [`${s.A}^..${s.A}`]);
  assert.deepEqual(s.board().jobs[0].review, [`${s.A}^..${s.A}`]);
});

test("AC1: a bad target is exit 2 and adds no job", async () => {
  const s = await reviewRepo({ review: null });
  for (const t of ["nope..HEAD", "docs/missing"]) {
    const c = s.ctx();
    assert.equal(await main(["job", "new", "--review", t, "x"], c), 2);
    assert.match(c.errors.join(""), new RegExp(`^review target "${t.replaceAll(".", "\\.")}": `));
  }
  const c = s.ctx();
  assert.equal(await main(["job", "new", "--review=-x", "x"], c), 2);
  assert.match(c.errors.join(""), /^review target "-x": /);
  assert.equal(c.calls.some((x) => x.cmd === "git" && x.args.includes("-x")), false, "no git call with the target");
  assert.equal(existsSync(join(s.repo, "factory/board.json")), false);
});

test("AC1: without --review the job has review: null; a board job without the field starts", async () => {
  const s = await reviewRepo({ review: null, feature: "export" });
  const r = await run(s, "job", "new", "export");
  assert.equal(r.code, 0);
  assert.equal(r.json.review, null);
  assert.equal(s.board().jobs[0].review, null);
  s.setBoard((b) => { delete b.jobs[0].review; });
  const c = s.ctx();
  assert.equal(await main(["job", "start", "001-export"], c), 0);
  assert.doesNotMatch(leadMessage(c), /Review:/);
});

test("AC1: --review with --spec-check stores both", async () => {
  const s = await reviewRepo({ review: null });
  const c = s.ctx();
  assert.equal(await main(["job", "new", "--review", "src", "--spec-check", "audit"], c), 0);
  assert.equal(c.output.at(-1), "queued 001-audit (spec check) (review: src)");
  assert.deepEqual([s.board().jobs[0].review, s.board().jobs[0].specCheck], [["src"], true]);
});

// AC2 – the lead's first message

test("AC2: the lead's first message names the targets, also on a resume", async () => {
  const s = await reviewRepo({ review: ["A^..A", "src"], start: false });
  const c = s.ctx();
  assert.equal(await main(["job", "start", s.id], c), 0);
  assert.ok(leadMessage(c).includes(`Review: ${s.A}^..${s.A}, src.`), leadMessage(c));
  s.setBoard((b) => { b.jobs[0].stage = "spec"; b.jobs[0].lead = null; });
  const r = s.ctx();
  assert.equal(await main(["job", "start", s.id], r), 0);
  assert.ok(leadMessage(r).includes(`Review: ${s.A}^..${s.A}, src.`));
  assert.ok(leadMessage(r).includes("Resume this job from its files."));
});

// AC4 – factory reviewers <job> audit

test("AC4: reviewers audit picks from the target files, no size S rule, writes targets.md, SKIPPED files and the block", async () => {
  const s = await reviewRepo();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "audit", size: "S", type: "review" }),
    "integration.md": "# Integration\n\nnotes\n" });
  const r = await run(s, "reviewers", s.id, "audit");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.picked.map((/** @type {{key: string}} */ p) => p.key), ["security", "code", "architecture"]);
  assert.deepEqual([r.json.round, r.json.targets, r.json.files], ["audit", ["src"], ["src/a.js", "src/b.js"]]);
  for (const k of ["ux", "ui"]) assert.equal(readFileSync(join(s.jobDir, `audit/review-${k}.md`), "utf8"), `VERDICT: SKIPPED – ${UI_SKIP}\n`);
  for (const k of ["security", "code", "architecture"]) assert.equal(existsSync(join(s.jobDir, `audit/review-${k}.md`)), false);
  assert.equal(readFileSync(join(s.jobDir, "audit/targets.md"), "utf8"),
    "# Review targets – 001-audit\n\nTargets: src\n\n## Files\n- src/a.js\n- src/b.js\n");
  const block = "## Reviewers (audit)\n- targets: src (2 files, list in JOB/audit/targets.md)\n- picked: security, code, architecture\n"
    + `- skipped: ux – ${UI_SKIP}\n- skipped: ui – ${UI_SKIP}\n`;
  assert.equal(readFileSync(join(s.jobDir, "integration.md"), "utf8"), `# Integration\n\nnotes\n\n${block}`);
  const c = s.ctx();
  assert.equal(await main(["reviewers", s.id, "audit"], c), 0);
  assert.ok(c.output.at(-1)?.startsWith("audit: start factory-security-reviewer, factory-code-reviewer, factory-architect"));
});

test("AC4: a target on ui files picks ux and ui also at size S", async () => {
  const s = await reviewRepo({ review: ["ui"] });
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ size: "S" }) });
  const r = await run(s, "reviewers", s.id, "audit");
  assert.deepEqual(r.json.picked.map((/** @type {{key: string}} */ p) => p.key), ["ux", "ui", "code", "architecture"]);
});

test("AC4: a rerun keeps a reviewer's audit file and replaces the block", async () => {
  const s = await reviewRepo();
  assert.equal((await run(s, "reviewers", s.id, "audit")).code, 0);
  writeFiles(s.jobDir, { "audit/review-ux.md": "VERDICT: CLEAN\n\n## Checked\n- ui\n",
    "integration.md": `${readFileSync(join(s.jobDir, "integration.md"), "utf8")}\n## Later\nmore\n` });
  assert.equal((await run(s, "reviewers", s.id, "audit")).code, 0);
  assert.equal(readFileSync(join(s.jobDir, "audit/review-ux.md"), "utf8"), "VERDICT: CLEAN\n\n## Checked\n- ui\n");
  const text = readFileSync(join(s.jobDir, "integration.md"), "utf8");
  assert.equal(text.split("## Reviewers (audit)").length, 2, text);
  assert.match(text, /## Later\nmore\n/);
});

test("027 AC3: the audit writes no round's picks to the board, only its own", async () => {
  const s = await reviewRepo();
  assert.equal((await run(s, "reviewers", s.id, "audit")).code, 0);
  assert.deepEqual(Object.keys(s.board().jobs[0].reviewerPicks), ["audit"]);
});

test("AC4: a job without targets is refused, no audit folder", async () => {
  const s = await reviewRepo({ review: null, feature: "export" });
  await main(["job", "new", "export"], s.ctx());
  await main(["job", "start", "001-export"], s.ctx());
  const r = await run(s, "reviewers", "001-export", "audit");
  assert.equal(r.code, 3);
  assert.match(r.err, /not a review job/);
  assert.equal(existsSync(join(s.repo, "factory/jobs/001-export/audit")), false);
});

test("AC4: a range whose files are all gone on main is refused and named", async () => {
  const s = await reviewRepo({ review: null });
  commit(s.repo, { "src/old.js": "o\n" }, "add old");
  const B = git(s.repo, "rev-parse", "HEAD");
  git(s.repo, "rm", "-q", "src/old.js");
  git(s.repo, "commit", "-q", "-m", "drop old");
  await main(["job", "new", "--review", B, "audit"], s.ctx());
  await main(["job", "start", s.id], s.ctx());
  const r = await run(s, "reviewers", s.id, "audit");
  assert.equal(r.code, 3);
  assert.match(r.err, new RegExp(`${B}\\^\\.\\.${B}.*match no file on main`));
  assert.equal(existsSync(join(s.jobDir, "audit")), false);
});

test("AC4: reviewers with round 0 or a word is a usage error", async () => {
  const s = await reviewRepo();
  assert.equal((await run(s, "reviewers", s.id, "0")).code, 2);
  assert.equal((await run(s, "reviewers", s.id, "foo")).code, 2);
});

// AC7 – the findings check in approve and rework

/** findings.md with F1–F3 and the given decisions. @param {string[]} decisions */
const findingsMd = (decisions) => `# Findings – 001-audit

Target: src
Lanes: security, code, architecture · skipped: ux (${UI_SKIP}), ui (${UI_SKIP})

## F1 – src/a.js:12
Severity: changes · Lanes: security, code · Decision: ${decisions[0]}
no check of x → add a check

## F2 – src/b.js:3
Severity: polish · Lanes: code · Decision: ${decisions[1]}
long name → shorten it
${decisions[2] ? `
## F3 – (no file)
Severity: follow-up · Lanes: architecture · Decision: ${decisions[2]}
Errors are swallowed → log them
` : ""}`;

/** A review job held for the findings check. @param {string[]|null} decisions null: no findings.md */
async function inFindingsCheck(decisions) {
  const s = await reviewRepo();
  if (decisions) writeFiles(s.jobDir, { "findings.md": findingsMd(decisions) });
  assert.equal(await main(["hold", s.id, "findings", "check"], s.ctx()), 0);
  // A report the lead could not deliver: approve and rework answer it.
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "audit", pendingReport: { text: "001-audit findings ready", tries: 5 } }) });
  return s;
}

test("AC7: approve in the findings check checks the decisions, sends go, the job goes on at stage audit", async () => {
  const s = await inFindingsCheck(["drop", "backlog"]);
  const r = await run(s, "approve", s.id);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json, { go: true, merging: null, approvedFix: [] });
  const b = s.board();
  assert.deepEqual([b.jobs[0].stage, b.jobs[0].waitingFor, b.mergeQueue], ["audit", null, []]);
  assert.deepEqual(sends(r.c), [["send", "lead-mr001", "go"]]);  assert.equal(JSON.parse(readFileSync(join(s.jobDir, "status/lead.json"), "utf8")).pendingReport, null);
});

test("AC7, AC2 (018): approve refuses invalid decisions, lists each, changes nothing, sends nothing", async () => {
  const s = await inFindingsCheck(["backlog", "later", "fix"]);
  const before = readFileSync(join(s.repo, "factory/board.json"), "utf8");
  const r = await run(s, "approve", s.id);
  assert.equal(r.code, 3);
  assert.equal(r.err, "001-audit: findings.md has decisions that are not fix, backlog or drop: F2 (later) – "
    + "set them with factory findings 001-audit F<n>=fix|backlog|drop, then factory approve 001-audit again");
  assert.deepEqual(r.json.invalid, ["F2 (later)"]);
  assert.doesNotMatch(r.err, /F1|F3/);
  assert.equal(readFileSync(join(s.repo, "factory/board.json"), "utf8"), before);
  assert.deepEqual([s.board().jobs[0].stage, s.board().jobs[0].waitingFor], ["needs-human", "findings check"]);
  assert.deepEqual(sends(r.c), []);
});

test("AC2 (018): approve in the findings check accepts fix, backlog and drop and sends exactly go", async () => {
  const s = await inFindingsCheck(["fix", "backlog", "drop"]);
  const r = await run(s, "approve", s.id);
  assert.equal(r.code, 0, r.err);
  const b = s.board();
  assert.deepEqual([b.jobs[0].stage, b.jobs[0].waitingFor], ["audit", null]);
  assert.deepEqual(sends(r.c), [["send", "lead-mr001", "go"]]);
});

test("AC7: approve without findings.md in the findings check changes nothing", async () => {
  const s = await inFindingsCheck(null);
  const before = readFileSync(join(s.repo, "factory/board.json"), "utf8");
  const r = await run(s, "approve", s.id);
  assert.equal(r.code, 3);
  assert.match(r.err, /no findings\.md yet: factory findings 001-audit/);
  assert.equal(readFileSync(join(s.repo, "factory/board.json"), "utf8"), before);
  assert.deepEqual(sends(r.c), []);
});

test("AC7: rework in the findings check sends audit again with the note", async () => {
  const s = await inFindingsCheck(["backlog", "backlog"]);
  writeFiles(s.jobDir, { "rework-1.md": "- security: look at src/b.js again\n" });
  const r = await run(s, "rework", s.id, join(s.jobDir, "rework-1.md"));
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json, { go: false, audit: true, file: "JOB/rework-1.md", merging: null });
  const b = s.board();
  assert.deepEqual([b.jobs[0].stage, b.jobs[0].waitingFor, b.mergeQueue], ["audit", null, []]);
  assert.deepEqual(sends(r.c), [["send", "lead-mr001", "audit again – details in JOB/rework-1.md"]]);  assert.equal(JSON.parse(readFileSync(join(s.jobDir, "status/lead.json"), "utf8")).pendingReport, null);
});

// AC8 – backlog findings in factory followups

test("AC8: followups adds every backlog finding, none for a dropped one, and rebuilds them on a rerun", async () => {
  const s = await reviewRepo();
  writeFiles(s.jobDir, { "findings.md": findingsMd(["backlog", "drop", "backlog"]), "follow-ups.md": "- moved polish item (lead)\n" });
  assert.equal((await run(s, "followups", s.id)).code, 0);
  const F1 = "- F1 src/a.js:12 – no check of x → add a check (finding F1, security, code audit)";
  const F3 = "- F3 (no file) – Errors are swallowed → log them (finding F3, architecture audit)";
  assert.equal(readFileSync(join(s.jobDir, "follow-ups.md"), "utf8"), `- moved polish item (lead)\n${F1}\n${F3}\n`);
  writeFiles(s.jobDir, { "findings.md": findingsMd(["drop", "drop", "backlog"]) });
  assert.equal((await run(s, "followups", s.id)).code, 0);
  assert.equal(readFileSync(join(s.jobDir, "follow-ups.md"), "utf8"), `- moved polish item (lead)\n${F3}\n`);
  assert.equal((await run(s, "followups", s.id)).code, 0);
  assert.equal(readFileSync(join(s.jobDir, "follow-ups.md"), "utf8"), `- moved polish item (lead)\n${F3}\n`);
});

// AC10 – the audit-only gate

/** A review job ready for the gate: findings.md (2 backlog, 1 drop), approved without a fix finding, and follow-ups.md. */
async function auditDone() {
  const s = await reviewRepo();
  s.setBoard((b) => { b.jobs[0].approvedFix = []; });
  writeFiles(s.jobDir, { "findings.md": findingsMd(["backlog", "drop", "backlog"]) });
  assert.equal((await run(s, "followups", s.id)).code, 0);
  return s;
}

test("AC10: the gate approves an audit-only job without a check or a review round", async () => {
  const s = await auditDone();
  const r = await run(s, "gate", s.id);
  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.auditOnly, true);
  const decision = readFileSync(join(s.jobDir, "decision.md"), "utf8");
  assert.match(decision, /^VERDICT: APPROVE\n/);
  assert.ok(decision.includes("audit only: 2 to the backlog, 1 dropped"), decision);
  const c = s.ctx();
  assert.equal(await main(["gate", s.id], c), 0);
  assert.equal(c.output.at(-1), "gate: APPROVE (audit only) – decision.md written");
});

test("AC10: the audit-only gate needs findings.md, valid decisions, follow-ups.md and a clean worktree", async () => {
  const s = await reviewRepo();
  s.setBoard((b) => { b.jobs[0].approvedFix = []; });
  writeFiles(s.jobDir, { "follow-ups.md": "None.\n" });
  let r = await run(s, "gate", s.id);
  assert.equal(r.code, 3);
  assert.deepEqual(r.json.problems, ["findings.md missing: factory findings 001-audit"]);

  writeFiles(s.jobDir, { "findings.md": findingsMd(["backlog", "later"]) });
  r = await run(s, "gate", s.id);
  assert.equal(r.code, 3);
  assert.match(r.json.problems.join("\n"), /F2 \(later\)/);

  writeFiles(s.jobDir, { "findings.md": findingsMd(["backlog", "drop"]) });
  writeFileSync(join(s.jobWt, "scratch.txt"), "x");
  rmSync(join(s.jobDir, "follow-ups.md"));
  r = await run(s, "gate", s.id);
  assert.equal(r.code, 3);
  assert.deepEqual(r.json.problems, ["follow-ups.md missing: factory followups 001-audit",
    "the job worktree has uncommitted changes: scratch.txt"]);
  assert.equal(existsSync(join(s.jobDir, "decision.md")), false);
});

test("AC10: a review job with a commit, and a normal job without one, run the normal gate", async () => {
  const s = await auditDone();
  commit(s.jobWt, { "src/a.js": "fixed\n" });
  let r = await run(s, "gate", s.id);
  assert.equal(r.code, 3);
  assert.match(r.json.problems.join("\n"), /no check at HEAD yet: factory check 001-audit/);
  assert.match(r.json.problems.join("\n"), /no review round yet/);

  const n = await reviewRepo({ review: null, feature: "export" });
  await main(["job", "new", "export"], n.ctx());
  await main(["job", "start", "001-export"], n.ctx());
  writeFiles(join(n.repo, "factory/jobs/001-export"), { "follow-ups.md": "None.\n" });
  r = await run(n, "gate", "001-export");
  assert.equal(r.code, 3);
  assert.match(r.json.problems.join("\n"), /no check at HEAD yet/);
  assert.match(r.json.problems.join("\n"), /no review round yet/);
});

// AC9, AC11 – the audit-only merge

/** The audit-only job approved and in the merge queue. */
async function auditQueued() {
  const s = await auditDone();
  assert.equal((await run(s, "gate", s.id)).code, 0);
  s.setBoard((b) => { b.jobs[0].stage = "merge-queue"; b.mergeQueue = [s.id]; });
  return s;
}

test("AC9, AC11: an audit-only job merges with no check and no rebase, also when main moved on", async () => {
  const s = await auditQueued();
  commit(s.repo, { "README.md": "news\n" }, "main moved on");
  const moved = git(s.repo, "rev-parse", "HEAD");
  const r = await run(s, "merge", s.id);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.needsFull, undefined);
  assert.deepEqual(sends(r.c).filter((x) => x[2]?.startsWith("rebase")), []);
  assert.equal(s.board().jobs[0].stage, "merged");
  assert.equal(git(s.repo, "merge-base", "--is-ancestor", moved, "HEAD"), "");
  const files = git(s.repo, "show", "--name-only", "--format=", "HEAD").split("\n").sort();
  assert.ok(files.includes("factory/history/001-audit/findings.md"), files.join(" "));
  assert.ok(files.includes("factory/history/001-audit/decision.md"));
  assert.ok(files.includes("factory/backlog.md"));
  const backlog = readFileSync(join(s.repo, "factory/backlog.md"), "utf8");
  assert.ok(backlog.includes("## Triage\n\n- [?] F1 src/a.js:12 – no check of x → add a check (finding F1, security, code audit) (from 001-audit)\n"), backlog);
  assert.doesNotMatch(backlog, /F2/);
  assert.equal(git(s.repo, "status", "--porcelain"), "");
  assert.equal(git(s.repo, "branch", "--list", "factory/001-audit"), "");
  assert.equal(existsSync(s.jobWt), false);
});

test("AC11: an audit-only job whose branch tip equals main merges without a check", async () => {
  const s = await auditQueued();
  const before = git(s.repo, "rev-parse", "HEAD");
  const r = await run(s, "merge", s.id);
  assert.equal(r.code, 0, r.err);
  assert.equal(git(s.repo, "rev-parse", "HEAD^"), before);
  assert.equal(s.board().jobs[0].stage, "merged");
});

test("AC11: a branch with a commit and no full check is still refused", async () => {
  const s = await auditQueued();
  commit(s.jobWt, { "src/a.js": "fixed\n" });
  const r = await run(s, "merge", s.id);
  assert.equal(r.code, 3);
  assert.equal(r.json.needsFull, true);
});

// AC12 – the audit stage in status

test("AC12: factory status shows the lead's audit stage", async () => {
  const s = await reviewRepo();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "audit", type: "review" }) });
  const c = s.ctx();
  assert.equal(await main(["status"], c), 0);
  assert.match(c.output.join("\n"), /^001-audit {2}\[review\] {2}audit\b/m);
});

test("AC11: a failing commit of an audit-only merge leaves main, the index and the backlog as they were", async () => {
  const s = await auditQueued();
  writeFiles(s.repo, { ".git/hooks/commit-msg": "#!/bin/sh\nexit 1\n" });
  chmodSync(join(s.repo, ".git/hooks/commit-msg"), 0o755);
  writeFiles(s.repo, { "factory/backlog.md": "# Backlog\n\n- [ ] mine\n" });
  const before = git(s.repo, "rev-parse", "HEAD");
  assert.equal(await main(["merge", s.id], s.ctx()), 1);
  assert.equal(git(s.repo, "rev-parse", "HEAD"), before);
  assert.equal(readFileSync(join(s.repo, "factory/backlog.md"), "utf8"), "# Backlog\n\n- [ ] mine\n");
  assert.equal(git(s.repo, "status", "--porcelain"), "?? factory/backlog.md");
  assert.equal(existsSync(join(s.repo, "factory/history/001-audit")), false);
});

// Job 018 (Fix Chosen Findings): go, reviewers, gate and followups with fix findings

/** The spec's findings: F1 src/a.js (security, code), F2 ui/x.css (ux), F3 no file (ui). @param {string[]} d decisions */
const fixFindings = (d = ["fix", "fix", "backlog"]) => `# Findings – 001-audit

Target: src
Lanes: security, ux, ui, code, architecture

## F1 – src/a.js:12
Severity: changes · Lanes: security, code · Decision: ${d[0]}
no check of x → add a check

## F2 – ui/x.css:3
Severity: polish · Lanes: ux · Decision: ${d[1]}
long name → shorten it

## F3 – (no file)
Severity: follow-up · Lanes: ui · Decision: ${d[2]}
Errors are swallowed → log them
`;

/** A started review job with a one-task plan, the findings (unless null) and spec.md (unless null).
 *  @param {{decisions?: string[]|null, spec?: string|null}} [opts] */
async function readyToGo({ decisions = ["fix", "fix", "backlog"], spec = null } = {}) {
  const s = await reviewRepo();
  writeFiles(s.jobDir, { "plan.md": "## Tasks\n- t1-fix | core | after: - | src/a.js\n",
    ...(decisions ? { "findings.md": fixFindings(decisions) } : {}), ...(spec === null ? {} : { "spec.md": spec }) });
  return s;
}

test("AC3: go refuses a spec that names a fix finding only outside a bracket or as another id", async () => {
  const s = await readyToGo({ spec: "# Spec\n\nAC1 [unit] add the check (F1)\n\nsee F2 and (F12)\n" });
  const before = readFileSync(join(s.repo, "factory/board.json"), "utf8");
  const r = await run(s, "go", s.id, "--self");
  assert.equal(r.code, 3);
  assert.equal(r.err, "spec.md does not name every fix finding: F2 – name each in an AC as (F<n>), then run factory go again");
  assert.deepEqual(r.json.missing, ["F2"]);
  assert.equal(readFileSync(join(s.repo, "factory/board.json"), "utf8"), before);
});

test("AC3: go accepts a spec that names every fix finding in a bracket; backlog findings are never needed", async () => {
  for (const spec of ["AC1 [unit] x (F1, F2)\n", "AC1 [unit] x (F1)\nAC2 [unit] y (CAP-AC7, F2)\n"]) {
    const s = await readyToGo({ spec });
    const r = await run(s, "go", s.id, "--self");
    assert.equal(r.code, 0, r.err);
    assert.equal(s.board().jobs[0].stage, "plan");
  }
});

test("AC3: go without spec.md lists every fix finding; without findings.md it says to collect them", async () => {
  let s = await readyToGo();
  let r = await run(s, "go", s.id, "--self");
  assert.equal(r.code, 3);
  assert.equal(r.err, "spec.md does not name every fix finding: F1, F2 – name each in an AC as (F<n>), then run factory go again");
  assert.deepEqual(r.json.missing, ["F1", "F2"]);
  s = await readyToGo({ decisions: null, spec: "AC1 (F1)\n" });
  r = await run(s, "go", s.id, "--self");
  assert.equal(r.code, 3);
  assert.equal(r.err, "no findings.md yet: factory findings 001-audit");
  assert.equal(s.board().jobs[0].stage, "spec");
});

test("AC3: go with only backlog and drop findings needs no spec", async () => {
  const s = await readyToGo({ decisions: ["backlog", "drop", "backlog"] });
  const r = await run(s, "go", s.id, "--self");
  assert.equal(r.code, 0, r.err);
  assert.equal(s.board().jobs[0].stage, "plan");
});

/** A review job with the findings (decisions d), approved at the findings check, and a job commit
 *  that changes only src/a.js. @param {string[]} [d] @param {object} [lead] lead.json */
async function fixRound(d = ["fix", "fix", "backlog"], lead = { size: "M" }) {
  const s = await reviewRepo();
  writeFiles(s.jobDir, { "findings.md": fixFindings(d), "status/lead.json": JSON.stringify(lead) });
  s.setBoard((b) => { b.jobs[0].approvedFix = d.flatMap((x, i) => x === "fix" ? [`F${i + 1}`] : []); });
  commit(s.jobWt, { "src/a.js": "fixed\n" });
  return s;
}
const keys = (/** @type {{picked: {key: string}[]}} */ j) => j.picked.map((p) => p.key);
const FIX_TEXT = '  fix findings: F1, F2 – name them in every reviewer\'s message as "fix findings: F1, F2 (JOB/findings.md)"';

test("AC4: a round picks the lanes of the fix findings, names them in integration.md, the text and the data", async () => {
  const s = await fixRound();
  const r = await run(s, "reviewers", s.id, "1");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(keys(r.json), ["security", "ux", "code", "architecture"]);
  assert.deepEqual(r.json.skipped, [{ key: "ui", why: UI_SKIP }]);
  assert.deepEqual(r.json.fix, ["F1", "F2"]);
  assert.equal(readFileSync(join(s.jobDir, "integration.md"), "utf8"),
    `## Reviewers (round 1)\n- fix findings: F1, F2\n- picked: security, ux, code, architecture\n- skipped: ui – ${UI_SKIP}\n`);
  assert.equal(existsSync(join(s.jobDir, "round-1/review-ux.md")), false);
  const c = s.ctx();
  assert.equal(await main(["reviewers", s.id, "1"], c), 0);
  assert.deepEqual(c.output.at(-1)?.split("\n"), ["round 1: start factory-security-reviewer, factory-ux-reviewer, factory-code-reviewer, factory-architect",
    FIX_TEXT, `  skipped ui: ${UI_SKIP}`]);
});

test("AC4: at size S the fix lanes are picked, the other lanes still dropped", async () => {
  const s = await fixRound(undefined, { size: "S" });
  const r = await run(s, "reviewers", s.id, "1");
  assert.deepEqual(keys(r.json), ["security", "ux", "code"]);
  assert.deepEqual(r.json.skipped.map((/** @type {{key: string}} */ x) => x.key), ["ui", "architecture"]);
});

test("AC4: the code reviewer is picked for a fix finding also when its paths miss; without a code reviewer it stays skipped", async () => {
  const s = await fixRound(["fix", "backlog", "backlog"]);
  writeFiles(s.jobDir, { "findings.md": fixFindings(["fix", "backlog", "backlog"]).replace("Lanes: security, code · Decision: fix", "Lanes: security · Decision: fix") });
  writeFiles(s.jobWt, { "factory/project.json": JSON.stringify({ ...CONFIG, reviewers: { ...CONFIG.reviewers, code: { paths: ["lib/**"] } } }) });
  let r = await run(s, "reviewers", s.id, "1");
  assert.deepEqual(keys(r.json), ["security", "code", "architecture"]);
  assert.deepEqual(r.json.fix, ["F1"]);

  const t = await fixRound();
  const { code: _, ...noCode } = CONFIG.reviewers;
  writeFiles(t.jobWt, { "factory/project.json": JSON.stringify({ ...CONFIG, reviewers: noCode }) });
  r = await run(t, "reviewers", t.id, "1");
  assert.deepEqual(keys(r.json), ["security", "ux", "architecture"]);
  assert.deepEqual(r.json.skipped, [{ key: "ui", why: UI_SKIP }, { key: "code", why: "not configured in factory/project.json" }]);
});

test("AC4: round 2 picks everyone round 1 ran plus the fix lanes", async () => {
  const s = await fixRound(undefined, { size: "S" });
  writeFiles(s.jobDir, { "round-1/review-ui.md": "VERDICT: PASS\n", "round-1/review-architecture.md": "VERDICT: SKIPPED – small job\n" });
  setPicks(s.repo, s.id, 1, ["security", "ux", "ui", "code"]);
  const r = await run(s, "reviewers", s.id, "2");
  assert.deepEqual(keys(r.json), ["security", "ux", "ui", "code"]);
  assert.deepEqual(r.json.fix, ["F1", "F2"]);
});

test("AC4: a round 2 with round 1's head keeps the fix lanes, whatever the new commits touch", async () => {
  const s = await fixRound();
  let r = await run(s, "reviewers", s.id, "1");
  assert.deepEqual(keys(r.json), ["security", "ux", "code", "architecture"]);
  writeFiles(s.jobDir, Object.fromEntries(keys(r.json).map((k) => [`round-1/review-${k}.md`, "VERDICT: PASS\n"])));
  commit(s.jobWt, { "docs/notes.md": "x\n" });
  r = await run(s, "reviewers", s.id, "2");
  assert.deepEqual(keys(r.json), ["security", "ux", "code"]);
  assert.deepEqual(r.json.fix, ["F1", "F2"]);
});

test("AC4: a review job without a fix finding picks from the diff alone, no fix field or line", async () => {
  const s = await fixRound(["backlog", "drop", "backlog"]);
  const r = await run(s, "reviewers", s.id, "1");
  assert.deepEqual(keys(r.json), ["security", "code", "architecture"]);
  assert.equal("fix" in r.json, false);
  assert.doesNotMatch(readFileSync(join(s.jobDir, "integration.md"), "utf8"), /fix findings/);
  rmSync(join(s.jobDir, "findings.md"));
  const n = await run(s, "reviewers", s.id, "1");
  assert.equal(n.code, 0, n.err);
  assert.equal("fix" in n.json, false);
});

const SPOT_CHECK = "## Spot check\n- AC1: removed the check, the test failed\n";
/** Round files: the AC5 setup (each fix finding closed by its own lane and code), or `over`
 *  replacing a reviewer's file. @param {Record<string, string>} [over] */
const roundFiles = (round = 1, over = {}) => Object.fromEntries(Object.entries({
  security: "VERDICT: PASS\n\n## Findings\n- F1 closed – src/a.js:12 checks x now\n",
  ux: "VERDICT: PASS\n\n## Findings\n- F2 closed – checked ui/x.css:3\n",
  ui: "VERDICT: SKIPPED – no changed file matches ui/**\n",
  code: `VERDICT: PASS\n\n${SPOT_CHECK}\n## Findings\n- F1 closed – checked in src/a.js:12\n- F2 closed – ui/x.css:3 uses the short name\n`,
  architecture: "VERDICT: PASS\n",
  ...over }).map(([k, v]) => [`round-${round}/review-${k}.md`, v]));
/** The lanes roundFiles does not SKIP: what factory reviewers would have picked. */
const ROUND_PICKS = ["security", "ux", "code", "architecture"];

/** A review job with fix findings ready for the gate: a fix commit, a green check at HEAD, follow-ups.md, round 1. */
async function fixGate() {
  const s = await fixRound();
  assert.equal(await main(["check", s.id], s.ctx()), 0);
  writeFiles(s.jobDir, { "follow-ups.md": "None.\n", ...roundFiles() });
  setPicks(s.repo, s.id, 1, ROUND_PICKS);
  return s;
}

test("AC5: the gate approves when the last round confirms every fix finding closed and names them in decision.md", async () => {
  const s = await fixGate();
  const r = await run(s, "gate", s.id);
  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.deepEqual(r.json.closed, ["F1", "F2"]);
  const decision = readFileSync(join(s.jobDir, "decision.md"), "utf8");
  assert.match(decision, /^VERDICT: APPROVE\n\nGate \(size M\): check-1 green at [0-9a-f]{7}, round 1: security PASS, ux PASS, ui SKIPPED, code PASS, architecture PASS; fix findings closed: F1, F2\.\n$/);
});

test("AC5: a fix finding nobody confirmed closed is refused with the lanes to rerun", async () => {
  const s = await fixGate();
  writeFiles(s.jobDir, roundFiles(1, { ux: "VERDICT: PASS\n",
    code: `VERDICT: PASS\n\n${SPOT_CHECK}\n## Findings\n- F1 closed – checked in src/a.js:12\n` }));
  const r = await run(s, "gate", s.id);
  assert.equal(r.code, 3);
  assert.deepEqual(r.json.problems, ['round-1: F2 is not confirmed closed (no "- F2 closed – …" line under ## Findings): '
    + "rerun the code reviewer and the reviewers of its lanes (ux)"]);
  assert.equal(existsSync(join(s.jobDir, "decision.md")), false);
});

test("AC5: one open line blocks a fix finding another reviewer calls closed", async () => {
  const s = await fixGate();
  writeFiles(s.jobDir, roundFiles(1, { ux: "VERDICT: PASS\n\n## Findings\n- F2 open – the long name is still in ui/y.css\n" }));
  const r = await run(s, "gate", s.id);
  assert.equal(r.code, 3);
  assert.deepEqual(r.json.problems, ["round-1: F2 is open in review-ux.md: the long name is still in ui/y.css"]);
});

test("AC5: only the last round counts, and only lines under ## Findings", async () => {
  const s = await fixGate();
  writeFiles(s.jobDir, roundFiles(2, { security: "VERDICT: PASS\n", ux: "VERDICT: PASS\n", code: `VERDICT: PASS\n\n${SPOT_CHECK}` }));
  setPicks(s.repo, s.id, 2, ROUND_PICKS);
  let r = await run(s, "gate", s.id);
  assert.equal(r.code, 3);
  assert.deepEqual(r.json.problems.map((/** @type {string} */ p) => p.split(" is ")[0]), ["round-2: F1", "round-2: F2"]);
  writeFiles(s.jobDir, roundFiles(2, { ux: "VERDICT: PASS\n",
    code: `VERDICT: PASS\n\n${SPOT_CHECK}\n## Findings\n- F1 closed – ok\n\n## Follow-ups\n- F2 closed – ui/x.css:3\n` }));
  r = await run(s, "gate", s.id);
  assert.equal(r.code, 3);
  assert.deepEqual(r.json.problems.map((/** @type {string} */ p) => p.split(" is ")[0]), ["round-2: F2"]);
});

test("AC5: a fix finding the human's rework moved to backlog needs no closed line", async () => {
  const s = await fixGate();
  writeFiles(s.jobDir, roundFiles(1, { ux: "VERDICT: PASS\n",
    code: `VERDICT: PASS\n\n${SPOT_CHECK}\n## Findings\n- F1 closed – checked in src/a.js:12\n` }));
  assert.equal((await run(s, "findings", s.id, "F2=backlog")).code, 3);
  writeFiles(s.jobDir, { "rework-1.md": "- F2 goes to the backlog\n" });
  assert.equal((await run(s, "rework", s.id, join(s.jobDir, "rework-1.md"), "F2=backlog")).code, 0);
  assert.deepEqual(s.board().jobs[0].approvedFix, ["F1"]);
  const r = await run(s, "gate", s.id);
  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.match(readFileSync(join(s.jobDir, "decision.md"), "utf8"), /; fix findings closed: F1\.\n$/);
});

test("AC5: the gate of a review job with a commit needs findings.md with valid decisions", async () => {
  const s = await fixGate();
  writeFiles(s.jobDir, { "findings.md": fixFindings(["fix", "fix", "later"]) });
  let r = await run(s, "gate", s.id);
  assert.equal(r.code, 3);
  assert.deepEqual(r.json.problems, ["findings.md has decisions that are not fix, backlog or drop: F3 (later) – "
    + "the manager sets them with factory findings 001-audit F<n>=fix|backlog|drop"]);
  rmSync(join(s.jobDir, "findings.md"));
  s.setBoard((b) => { b.jobs[0].approvedFix = []; });
  r = await run(s, "gate", s.id);
  assert.equal(r.code, 3);
  assert.deepEqual(r.json.problems, ["findings.md missing: factory findings 001-audit"]);
});

test("AC5: the audit-only gate uses the same text for invalid decisions", async () => {
  const s = await reviewRepo();
  s.setBoard((b) => { b.jobs[0].approvedFix = []; });
  writeFiles(s.jobDir, { "follow-ups.md": "None.\n", "findings.md": findingsMd(["backlog", "later"]) });
  const r = await run(s, "gate", s.id);
  assert.equal(r.code, 3);
  assert.deepEqual(r.json.problems, ["findings.md has decisions that are not fix, backlog or drop: F2 (later) – "
    + "the manager sets them with factory findings 001-audit F<n>=fix|backlog|drop"]);
});

// AC6 – fix findings never reach the backlog

test("AC6: followups adds the backlog finding, none for a fix or dropped one", async () => {
  const s = await reviewRepo();
  writeFiles(s.jobDir, { "findings.md": fixFindings(["fix", "drop", "backlog"]) });
  assert.equal((await run(s, "followups", s.id)).code, 0);
  assert.equal(readFileSync(join(s.jobDir, "follow-ups.md"), "utf8"),
    "- F3 (no file) – Errors are swallowed → log them (finding F3, ui audit)\n");
});

test("mixed preset: the audit's picks go on the board, with the codex start command", async () => {
  const s = await reviewRepo();
  useMixed(s);
  const c = s.ctx();
  assert.equal(await main(["reviewers", s.id, "audit"], c), 0, c.errors.join("\n"));
  assert.ok(c.output.at(-1)?.endsWith(`\n  codex: factory agent start ${s.id} security-reviewer code-reviewer architecture-reviewer --audit\n  subagents: none`), c.output.at(-1));
  const job = s.board().jobs[0];
  assert.deepEqual(job.reviewerPicks, { audit: ["security", "code", "architecture"] });
  assert.deepEqual(job.reviewerNotes, { audit: { lanes: [], fix: [], design: false } });
  assert.equal(job.reviewerHeads, undefined);
  // The audit is no review round: the gate still asks for the first one.
  const g = await run(s, "gate", s.id);
  assert.doesNotMatch(JSON.stringify(g.json), /NaN|round-audit/);
});
