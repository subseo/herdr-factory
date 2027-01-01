import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { CONFIG, REVIEW_CONFIG, startedJob, lastJson, patchJob, setManager, setPicks, useMixed } from "./helpers/job-setup.js";

const REVIEWS = { security: "SKIPPED – no match", ux: "PASS", ui: "PASS", code: "PASS", architecture: "PASS" };
const SPOT = "## Spot check\n- AC1: broke it, test failed\n";
/** The lanes REVIEWS has not SKIPPED: what factory reviewers picked for readyJob's round 1. */
const PICKED = ["ux", "ui", "code", "architecture"];

/** A job with a green full check at HEAD, a passing round 1 and follow-ups. `files`: the job's commit. @param {Record<string, string>} [files] */
async function readyJob(files = { "src/types.ts": "b\n" }, /** @type {Parameters<typeof startedJob>[0]} */ opts = {}) {
  const s = await startedJob(opts);
  commit(s.jobWt, files);
  await main(["check", "001-export", "--full"], s.ctx());
  writeFiles(s.jobDir, { "follow-ups.md": "None.\n",
    ...Object.fromEntries(Object.entries(REVIEWS).map(([k, v]) => [`round-1/review-${k}.md`, v === "PASS" && k === "code" ? `VERDICT: PASS\n\n${SPOT}` : `VERDICT: ${v}\n`])) });
  setPicks(s.repo, "001-export", 1, PICKED);
  return s;
}

test("gate approves a job with a green full check at HEAD, a passing last round and follow-ups", async () => {
  const s = await readyJob();
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 0);
  assert.equal(lastJson(c).ok, true);
  const decision = readFileSync(join(s.jobDir, "decision.md"), "utf8");
  assert.match(decision, /^VERDICT: APPROVE\n/);
  assert.match(decision, /size M/);
  assert.match(decision, /check-1 green at [0-9a-f]{7}/);
  assert.match(decision, /round 1: security SKIPPED, ux PASS, ui PASS, code PASS, architecture PASS/);
});

test("gate refuses when the last full check is older than HEAD", async () => {
  const s = await readyJob();
  commit(s.jobWt, { "src/types.ts": "c\n" });
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  assert.match(lastJson(c).problems.join("\n"), /no check at HEAD yet: factory check 001-export/);
});

test("gate refuses CHANGES, missing review files, missing follow-ups and a dirty job worktree", async () => {
  const s = await startedJob();
  commit(s.jobWt, { "src/types.ts": "b\n" });
  await main(["check", "001-export", "--full"], s.ctx());
  writeFiles(s.jobDir, { "round-1/review-code.md": "VERDICT: CHANGES\n", "round-1/review-ux.md": "VERDICT: PASS\n" });
  writeFileSync(join(s.jobWt, "scratch.txt"), "x");
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  const problems = lastJson(c).problems.join("\n");
  assert.match(problems, /round-1: code says CHANGES/);
  assert.match(problems, /round-1: review-security\.md missing/);
  assert.match(problems, /follow-ups\.md missing/);
  assert.match(problems, /uncommitted changes: scratch\.txt/);
  assert.doesNotMatch(problems, /check-1|no check at HEAD/);
});

test("gate without any full check or review round says what to run", async () => {
  const s = await startedJob();
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  const problems = lastJson(c).problems.join("\n");
  assert.match(problems, /no check at HEAD yet: factory check 001-export/);
  assert.match(problems, /no review round yet/);
});

test("gate accepts only PASS or SKIPPED and needs at least one PASS", async () => {
  const s = await readyJob();
  writeFiles(s.jobDir, { "round-1/review-code.md": "VERDICT: REQUEST CHANGES\n", "round-1/review-ui.md": "" });
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  const problems = lastJson(c).problems.join("\n");
  assert.match(problems, /round-1: code verdict is not PASS or SKIPPED \(REQUEST\)/);
  assert.match(problems, /round-1: ui verdict is not PASS or SKIPPED \(none\)/);

  const t = await readyJob();
  writeFiles(t.jobDir, Object.fromEntries(Object.keys(REVIEWS).map((k) => [`round-1/review-${k}.md`, "VERDICT: SKIPPED – x\n"])));
  const d = t.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], d), 3);
  assert.match(lastJson(d).problems.join("\n"), /no reviewer passed round 1/);
});

test("gate refuses a full check that ran on uncommitted edits which are gone now", async () => {
  const s = await startedJob();
  commit(s.jobWt, { "src/types.ts": "b\n" });
  writeFileSync(join(s.jobWt, "src/types.ts"), "uncommitted\n");
  await main(["check", "001-export", "--full"], s.ctx());
  writeFileSync(join(s.jobWt, "src/types.ts"), "b\n");
  writeFiles(s.jobDir, { "follow-ups.md": "None.\n",
    ...Object.fromEntries(Object.entries(REVIEWS).map(([k, v]) => [`round-1/review-${k}.md`, v === "PASS" && k === "code" ? `VERDICT: PASS\n\n${SPOT}` : `VERDICT: ${v}\n`])) });
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  assert.match(lastJson(c).problems.join("\n"), /ran on uncommitted changes/);
});

test("gate: an affected check at HEAD that covers the diff is enough", async () => {
  const s = await startedJob();
  commit(s.jobWt, { "ui/a.ts": "x\n" });
  await main(["check", "001-export"], s.ctx());
  assert.equal(JSON.parse(readFileSync(join(s.jobDir, "check-1.json"), "utf8")).full, false);
  writeFiles(s.jobDir, { "follow-ups.md": "None.\n",
    ...Object.fromEntries(Object.entries(REVIEWS).map(([k, v]) => [`round-1/review-${k}.md`, v === "PASS" && k === "code" ? `VERDICT: PASS\n\n${SPOT}` : `VERDICT: ${v}\n`])) });
  setPicks(s.repo, "001-export", 1, PICKED);
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 0);
  assert.match(readFileSync(join(s.jobDir, "decision.md"), "utf8"), /check-1 green at [0-9a-f]{7}/);
});

test("gate: an affected check that misses a component is not enough", async () => {
  const s = await startedJob();
  commit(s.jobWt, { "src/types.ts": "b\n", "ui/a.ts": "x\n" });
  const head = git(s.jobWt, "rev-parse", "HEAD");
  const tree = (await import("../src/code-state.js")).fingerprint;
  writeFiles(s.jobDir, { "check-1.json": JSON.stringify({ n: 1, full: false, ok: true, head, components: ["ui"],
    tree: await tree(s.ctx(), s.jobWt) }) });
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  assert.match(lastJson(c).problems.join("\n"), /check-1 does not cover core: factory check 001-export/);
});

test("[live] in the spec needs a green live run at HEAD", async () => {
  const s = await readyJob();
  writeFiles(s.jobDir, { "spec.md": "- AC1 [live] the export button works\n" });
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  assert.match(lastJson(c).problems.join("\n"), /spec has \[live\] ACs: run factory live 001-export -- <the script plan\.md names>/);
  assert.equal(await main(["live", "001-export", "--", "true"], s.ctx()), 0);
  const c2 = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c2), 0);
});

test("a live run on uncommitted changes does not count; one whose script leaves a file does", async () => {
  const s = await readyJob();
  writeFiles(s.jobDir, { "spec.md": "- AC1 [live] the export button works\n" });
  writeFileSync(join(s.jobWt, "scratch.txt"), "not committed\n");
  const cl = s.ctx();
  assert.equal(await main(["live", "001-export", "--json", "--", "true"], cl), 0);
  assert.equal(lastJson(cl).clean, false);
  rmSync(join(s.jobWt, "scratch.txt"));
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  assert.match(lastJson(c).problems.join("\n"), /live-1 ran on uncommitted changes: commit them, then run factory live 001-export again/);
  assert.equal(await main(["live", "001-export", "--", "echo out > live-output.txt"], s.ctx()), 0);
  rmSync(join(s.jobWt, "live-output.txt"));
  const c2 = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c2), 0, lastJson(c2).problems?.join("\n"));
});

test("a task's live run does not count for the gate", async () => {
  const s = await readyJob();
  writeFiles(s.jobDir, { "spec.md": "- AC1 [live] the export button works\n" });
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  assert.equal(await main(["live", "001-export", "--task", "t1-contract", "--", "true"], s.ctx()), 0);
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  assert.match(lastJson(c).problems.join("\n"), /spec has \[live\] ACs/);
});

test("a code PASS without a spot check does not pass the gate", async () => {
  const s = await readyJob();
  writeFiles(s.jobDir, { "round-1/review-code.md": "VERDICT: PASS\n\nChecked.\n\n## CHANGES\nNone.\n" });
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  assert.ok(lastJson(c).problems.includes('round-1: review-code.md has no "## Spot check" section: rerun the code reviewer'
    + ' – it must write "## Spot check" with the checked ACs and results, or "None: <why>"; a lane never replaces it'), lastJson(c).problems.join("\n"));
});

test("an empty spot check section does not count", async () => {
  const s = await readyJob();
  writeFiles(s.jobDir, { "round-1/review-code.md": "VERDICT: PASS\n\n## Spot check\n  \n\n## CHANGES\nNone.\n" });
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  assert.match(lastJson(c).problems.join("\n"), /round-1: review-code.md has no "## Spot check" section/);
});

test("a spot check of None with a reason, last in the file, counts", async () => {
  const s = await readyJob();
  writeFiles(s.jobDir, { "round-1/review-code.md": "VERDICT: PASS\n\n## CHANGES\nNone.\n\n## Spot check\nNone: docs-only diff\n" });
  assert.equal(await main(["gate", "001-export", "--json"], s.ctx()), 0);
});

/** integration.md's `## Reviewers (round <n>)` block as factory reviewers writes it. @param {number} n @param {string} picked */
const reviewersBlock = (n, picked) => `## Reviewers (round ${n})\n- picked: ${picked}\n- skipped: security – no changed file matches\n`;
/** A passing round-<n>/ (security SKIPPED, the rest PASS). @param {number} n */
const passingRound = (n) => Object.fromEntries(Object.entries(REVIEWS).map(([k, v]) => [`round-${n}/review-${k}.md`, k === "code" ? `VERDICT: PASS\n\n${SPOT}` : `VERDICT: ${v}\n`]));
const NO_PICKS = (/** @type {number} */ n) => `round-${n}: the board has no reviewer picks for round ${n}: run factory reviewers 001-export ${n} – a round folder made by hand does not count`;

test("AC4 the gate refuses a last round without board picks, whatever integration.md says", async () => {
  const s = await readyJob();
  const b = JSON.parse(readFileSync(join(s.repo, "factory/board.json"), "utf8"));
  delete b.jobs[0].reviewerPicks;
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  assert.deepEqual(lastJson(c).problems, [NO_PICKS(1)]);

  // Picks only for round 1, round 2 made by hand.
  const t = await readyJob();
  writeFiles(t.jobDir, passingRound(2));
  const d = t.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], d), 3);
  assert.deepEqual(lastJson(d).problems, [NO_PICKS(2)]);

  // integration.md's block does not stand in for the board.
  const u = await readyJob();
  setPicks(u.repo, "001-export", 1, null);
  writeFiles(u.jobDir, { "integration.md": `# Integration\n\n${reviewersBlock(1, "ux, ui, code, architecture")}` });
  const e = u.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], e), 3);
  assert.deepEqual(lastJson(e).problems, [NO_PICKS(1)]);
});

test("AC5 the gate takes the picked lanes only from the board", async () => {
  const s = await readyJob();
  setPicks(s.repo, "001-export", 1, ["security", "ux", "ui", "code", "architecture"]);
  writeFiles(s.jobDir, { "integration.md": `# Integration\r\n\r\n${reviewersBlock(1, "ux, ui, code, architecture").replaceAll("\n", "\r\n")}` });
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  const problems = lastJson(c).problems;
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /^round-1: security is SKIPPED but factory reviewers picked it/);
  assert.match(problems[0], /round-1\/review-security\.md/);
  assert.match(problems[0], /rerun that reviewer/);

  // A block that lists security does not count when the board did not pick it.
  const t = await readyJob();
  writeFiles(t.jobDir, { "integration.md": reviewersBlock(1, "security, ux, ui, code, architecture") });
  assert.equal(await main(["gate", "001-export", "--json"], t.ctx()), 0);

  // Only the last round's picks count: round 1 picked security, round 2 did not.
  const u = await readyJob();
  setPicks(u.repo, "001-export", 1, ["security", "code"]);
  setPicks(u.repo, "001-export", 2, ["code", "architecture"]);
  writeFiles(u.jobDir, passingRound(2));
  assert.equal(await main(["gate", "001-export", "--json"], u.ctx()), 0);
});

test("AC6 a round on the board counts as a round even without its folder", async () => {
  const s = await readyJob();
  setPicks(s.repo, "001-export", 2, ["code", "architecture"]);
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  const problems = lastJson(c).problems;
  assert.deepEqual(problems.filter((/** @type {string} */ p) => p.includes("missing")),
    ["security", "ux", "ui", "code", "architecture"].map((k) => `round-2: review-${k}.md missing`));
  assert.ok(!problems.some((/** @type {string} */ p) => p.includes("round-1")), problems.join("\n"));
});

test("AC7 a code review with CRLF line ends keeps its Spot check", async () => {
  const s = await readyJob();
  writeFiles(s.jobDir, { "round-1/review-code.md": "VERDICT: PASS\r\n\r\n## Spot check\r\n- AC1: broke it, test failed\r\n" });
  assert.equal(await main(["gate", "001-export", "--json"], s.ctx()), 0);

  const t = await readyJob();
  writeFiles(t.jobDir, { "round-1/review-code.md": "VERDICT: PASS\r\n\r\n## Spot check\r\n\r\n## CHANGES\r\nNone.\r\n" });
  const c = t.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  assert.match(lastJson(c).problems.join("\n"), /round-1: review-code.md has no "## Spot check" section/);
});

/**
 * A REVIEW_CONFIG job whose diff is `files`, round 1 from a real factory reviewers run, every
 * picked reviewer PASS (the CLI's SKIPPED files stay), follow-ups written. `size`: status/lead.json.
 * @param {Record<string, string>} files @param {string} [size]
 */
async function reviewedJob(files, size) {
  const t = await startedJob({ config: REVIEW_CONFIG });
  const setBoard = (/** @type {(b: any) => void} */ fn) => {
    const b = t.board();
    fn(b);
    writeFileSync(join(t.repo, "factory/board.json"), JSON.stringify(b, null, 2));
  };
  const s = { ...t, setBoard };
  if (size) writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ size }) });
  commit(s.jobWt, files);
  await passRound(s, 1);
  writeFiles(s.jobDir, { "follow-ups.md": "None.\n" });
  return s;
}
/** Runs factory reviewers for round `n` and writes PASS for every reviewer it picked.
 *  @param {{ctx: () => any, jobDir: string}} s @param {number} n @returns {Promise<string[]>} the picked keys */
async function passRound(s, n) {
  const c = s.ctx();
  assert.equal(await main(["reviewers", "001-export", String(n), "--json"], c), 0);
  const keys = lastJson(c).picked.map((/** @type {{key: string}} */ p) => p.key);
  writeFiles(s.jobDir, Object.fromEntries(keys.map((/** @type {string} */ k) =>
    [`round-${n}/review-${k}.md`, k === "code" ? `VERDICT: PASS\n\n${SPOT}` : "VERDICT: PASS\n"])));
  return keys;
}
/** Commits `files` to the job, runs factory check, then the gate. @param {{ctx: () => any, jobWt: string}} s @param {Record<string, string>} files */
async function commitCheckGate(s, files) {
  commit(s.jobWt, files);
  assert.equal(await main(["check", "001-export"], s.ctx()), 0);
  const c = s.ctx();
  return { code: await main(["gate", "001-export", "--json"], c), problems: lastJson(c).problems };
}
const NEEDS = (/** @type {string} */ keys) => `round-1: the diff at HEAD needs ${keys}, which factory reviewers did not pick for round 1: `
  + "run factory reviewers 001-export 2 and the reviewers it picks";

test("AC3 the gate refuses a commit after the round that needs a reviewer the round did not pick", async () => {
  const s = await reviewedJob({ "ui/a.css": "x\n" });
  const r = await commitCheckGate(s, { "src/auth.js": "x\n" });
  assert.equal(r.code, 3);
  assert.deepEqual(r.problems, [NEEDS("security")]);

  // A docs-only round 1 picked only code; a ui commit needs ux, ui and architecture.
  const t = await reviewedJob({ "README.md": "x\n" });
  assert.deepEqual(t.board().jobs[0].reviewerPicks, { 1: ["code"] });
  const u = await commitCheckGate(t, { "ui/a.css": "x\n" });
  assert.equal(u.code, 3);
  assert.deepEqual(u.problems, [NEEDS("ux, ui, architecture")]);
});

test("AC4 a new round at HEAD clears the recheck", async () => {
  const s = await reviewedJob({ "ui/a.css": "x\n" });
  assert.equal((await commitCheckGate(s, { "src/auth.js": "x\n" })).code, 3);
  assert.ok((await passRound(s, 2)).includes("security"));
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 0, lastJson(c).problems?.join("\n"));
  assert.match(readFileSync(join(s.jobDir, "decision.md"), "utf8"),
    /round 2: security PASS, ux PASS \(round 1\), ui PASS \(round 1\), code PASS, architecture PASS \(round 1\)/);
});

test("AC5 no new round when the commit after the round stays in the picked lanes", async () => {
  // Today's rule: a board without reviewerHeads (a round from before the update).
  const s = await reviewedJob({ "ui/a.css": "x\n" });
  s.setBoard((b) => { delete b.jobs[0].reviewerHeads; });
  assert.equal((await commitCheckGate(s, { "ui/b.css": "x\n" })).code, 0);

  // An S job: round 1 picks code; a ui commit needs nothing more, a src commit needs security.
  const t = await reviewedJob({ "ui/a.css": "x\n" }, "S");
  assert.deepEqual(t.board().jobs[0].reviewerPicks, { 1: ["code"] });
  assert.equal((await commitCheckGate(t, { "ui/b.css": "x\n" })).code, 0);
  const u = await reviewedJob({ "ui/a.css": "x\n" }, "S");
  const r = await commitCheckGate(u, { "src/x.js": "x\n" });
  assert.equal(r.code, 3);
  assert.deepEqual(r.problems, [NEEDS("security")]);
});

// Rounds 2+ run only the affected lanes: with reviewerHeads the gate reasons per lane.

test("the gate accepts a lane that passed in an earlier round and was not touched since", async () => {
  const s = await reviewedJob({ "src/a.js": "x\n" });
  assert.deepEqual(s.board().jobs[0].reviewerPicks, { 1: ["security", "code", "architecture"] });
  writeFiles(s.jobDir, { "round-1/review-security.md": "VERDICT: CHANGES\n" });
  commit(s.jobWt, { "src/a.js": "fixed\n" });
  assert.equal(await main(["check", "001-export"], s.ctx()), 0);
  assert.deepEqual(await passRound(s, 2), ["security", "code"]);
  assert.match(readFileSync(join(s.jobDir, "round-2/review-architecture.md"), "utf8"), /^VERDICT: SKIPPED/);
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 0, lastJson(c).problems?.join("\n"));
  assert.match(readFileSync(join(s.jobDir, "decision.md"), "utf8"), /round 2: security PASS, ux SKIPPED, ui SKIPPED, code PASS, architecture PASS \(round 1\)/);
});

test("the gate asks for a new round when a lane's paths changed after its last review", async () => {
  const s = await reviewedJob({ "src/a.js": "x\n", "ui/a.css": "x\n" });
  writeFiles(s.jobDir, { "round-1/review-security.md": "VERDICT: CHANGES\n" });
  commit(s.jobWt, { "src/a.js": "fixed\n" });
  assert.deepEqual(await passRound(s, 2), ["security", "code"]);
  const r = await commitCheckGate(s, { "ui/b.css": "x\n" });
  assert.equal(r.code, 3);
  assert.deepEqual(r.problems, [
    "ux: the commits after round 1 touch its paths: run factory reviewers 001-export 3 and the reviewers it picks",
    "ui: the commits after round 1 touch its paths: run factory reviewers 001-export 3 and the reviewers it picks"]);
  // Round 3 picks them and clears it.
  assert.deepEqual(await passRound(s, 3), ["ux", "ui", "code"]);
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 0, lastJson(c).problems?.join("\n"));

  // Also in the last round: a commit after it that touches a lane it reviewed.
  const t = await reviewedJob({ "ui/a.css": "x\n" });
  const u = await commitCheckGate(t, { "ui/b.css": "x\n" });
  assert.equal(u.code, 3);
  assert.deepEqual(u.problems, [
    "ux: the commits after round 1 touch its paths: run factory reviewers 001-export 2 and the reviewers it picks",
    "ui: the commits after round 1 touch its paths: run factory reviewers 001-export 2 and the reviewers it picks"]);
});

test("a rerun of a round keeps its head: the commits after the review still need a new round", async () => {
  const touched = (/** @type {number} */ next) => ["ux", "ui"].map((k) =>
    `${k}: the commits after round 1 touch its paths: run factory reviewers 001-export ${next} and the reviewers it picks`);
  // A rerun of the last round.
  const s = await reviewedJob({ "ui/a.css": "x\n" });
  assert.deepEqual((await commitCheckGate(s, { "ui/b.css": "x\n" })).problems, touched(2));
  assert.equal(await main(["reviewers", "001-export", "1"], s.ctx()), 0);
  let c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  assert.deepEqual(lastJson(c).problems, touched(2));

  // A rerun of an earlier round.
  const t = await reviewedJob({ "src/a.js": "x\n", "ui/a.css": "x\n" });
  writeFiles(t.jobDir, { "round-1/review-security.md": "VERDICT: CHANGES\n" });
  commit(t.jobWt, { "src/a.js": "fixed\n" });
  assert.deepEqual(await passRound(t, 2), ["security", "code"]);
  assert.deepEqual((await commitCheckGate(t, { "ui/b.css": "x\n" })).problems, touched(3));
  writeFiles(t.jobDir, { "round-1/review-security.md": "VERDICT: PASS\n" });
  assert.equal(await main(["reviewers", "001-export", "1"], t.ctx()), 0);
  c = t.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  assert.deepEqual(lastJson(c).problems, touched(3));
});

test("after factory job rebase, main's own changes do not pull lanes back into the next round or the gate", async () => {
  const s = await reviewedJob({ "src/a.js": "x\n" });
  assert.deepEqual(s.board().jobs[0].reviewerPicks, { 1: ["security", "code", "architecture"] });
  commit(s.repo, { "src/b.js": "main\n", "ui/x.css": "main\n" });
  assert.equal(await main(["job", "rebase", "001-export"], s.ctx()), 0);
  assert.equal(await main(["check", "001-export"], s.ctx()), 0);
  let c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 0, lastJson(c).problems?.join("\n"));
  // The job's own src commit needs security again; main's ui file needs nobody.
  const r = await commitCheckGate(s, { "src/a.js": "y\n" });
  assert.deepEqual(r.problems, ["security: the commits after round 1 touch its paths: run factory reviewers 001-export 2 and the reviewers it picks"]);
  assert.deepEqual(await passRound(s, 2), ["security", "code"]);
  c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 0, lastJson(c).problems?.join("\n"));
});

test("the gate checks the paths of a lane that is also always", async () => {
  const config = { ...REVIEW_CONFIG, reviewers: { ...REVIEW_CONFIG.reviewers, architecture: { always: true, paths: ["src/**"] } } };
  const s = await startedJob({ config });
  commit(s.jobWt, { "src/a.js": "x\n" });
  assert.deepEqual(await passRound(s, 1), ["security", "code", "architecture"]);
  writeFiles(s.jobDir, { "follow-ups.md": "None.\n" });
  const r = await commitCheckGate(s, { "README.md": "x\n" });
  assert.equal(r.code, 0, r.problems?.join("\n"));
  const u = await commitCheckGate(s, { "src/a.js": "y\n" });
  assert.deepEqual(u.problems, ["security", "architecture"].map((k) =>
    `${k}: the commits after round 1 touch its paths: run factory reviewers 001-export 2 and the reviewers it picks`));
});

test("the gate counts a lane as touched when its round's head is unknown or not in the branch", async () => {
  for (const head of ["0".repeat(40), "HEAD", null]) {
    const s = await reviewedJob({ "src/a.js": "x\n", "ui/a.css": "x\n" });
    writeFiles(s.jobDir, { "round-1/review-security.md": "VERDICT: CHANGES\n" });
    commit(s.jobWt, { "src/a.js": "fixed\n" });
    assert.equal(await main(["check", "001-export"], s.ctx()), 0);
    assert.deepEqual(await passRound(s, 2), ["security", "code"]);
    s.setBoard((b) => { if (head === null) delete b.jobs[0].reviewerHeads["1"]; else b.jobs[0].reviewerHeads["1"] = head; });
    const c = s.ctx();
    assert.equal(await main(["gate", "001-export", "--json"], c), 3, String(head));
    assert.deepEqual(lastJson(c).problems, ["ux", "ui"].map((k) =>
      `${k}: the commits after round 1 touch its paths: run factory reviewers 001-export 3 and the reviewers it picks`), String(head));
  }
});

test("the gate needs the code reviewer in the last round, and a lane picked earlier that is not PASS", async () => {
  const s = await reviewedJob({ "src/a.js": "x\n" });
  commit(s.jobWt, { "ui/a.css": "x\n" });
  assert.equal(await main(["check", "001-export"], s.ctx()), 0);
  assert.equal(await main(["reviewers", "001-export", "2"], s.ctx()), 0);
  writeFiles(s.jobDir, { "round-2/review-ux.md": "VERDICT: PASS\n", "round-2/review-ui.md": "VERDICT: PASS\n",
    "round-2/review-code.md": "VERDICT: SKIPPED – x\n", "round-1/review-security.md": "VERDICT: CHANGES\n" });
  s.setBoard((b) => { b.jobs[0].reviewerPicks["2"] = ["ux", "ui"]; });
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  assert.deepEqual(lastJson(c).problems, [
    "security: its last review (round 1) is not PASS (CHANGES): run factory reviewers 001-export 3 and the reviewers it picks",
    "code: the code reviewer reviewed round 1, not the last round 2: run factory reviewers 001-export 3 and the reviewers it picks"]);
});

/** A job whose test command leaves test-out.txt (not ignored), with a green full check at HEAD and round 1 done. */
async function jobWithTestOutput() {
  const config = { version: 1, components: { core: { paths: ["src/**"], test: "echo ok > test-out.txt" }, ui: { paths: ["ui/**"], test: "true" } } };
  const s = await startedJob({ config });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  await main(["check", "001-export", "--full"], s.ctx());
  writeFiles(s.jobDir, { "follow-ups.md": "None.\n",
    ...Object.fromEntries(Object.entries(REVIEWS).map(([k, v]) => [`round-1/review-${k}.md`, v === "PASS" && k === "code" ? `VERDICT: PASS\n\n${SPOT}` : `VERDICT: ${v}\n`])) });
  setPicks(s.repo, "001-export", 1, PICKED);
  return s;
}

test("gate takes a clean full check whose tests left a file git does not ignore, kept or deleted", async () => {
  const s = await jobWithTestOutput();
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 0);
  assert.match(c.output.join("\n"), /the checks leave test-out\.txt, which git does not ignore/);
  assert.match(readFileSync(join(s.jobDir, "decision.md"), "utf8"), /\nNote: the checks leave test-out\.txt, which git does not ignore/);
  rmSync(join(s.jobWt, "test-out.txt"));
  const d = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], d), 0);
});

test("gate still refuses an edit made after a clean check whose tests left a file", async () => {
  const s = await jobWithTestOutput();
  writeFileSync(join(s.jobWt, "src/types.ts"), "edited after the check\n");
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  assert.match(lastJson(c).problems.join("\n"), /uncommitted changes: .*src\/types\.ts/);
});

test("gate notes the files the checks left even after the lead deleted them", async () => {
  const s = await jobWithTestOutput();
  rmSync(join(s.jobWt, "test-out.txt"));
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 0);
  assert.match(readFileSync(join(s.jobDir, "decision.md"), "utf8"), /\nNote: the checks leave test-out\.txt, which git does not ignore/);
});

/** The core component of CONFIG with `over`, plus ui: a factory/project.json for the job's commit. @param {object} over @param {object} [top] */
const coreConfig = (over, top = {}) => JSON.stringify({ ...CONFIG, ...top,
  components: { ...CONFIG.components, core: { ...CONFIG.components.core, ...over } } });
/** The human approves the spec check of 001-export with `spec` as JOB/spec.md. @param {Awaited<ReturnType<typeof startedJob>>} s @param {string} spec */
async function specApproved(s, spec) {
  writeFiles(s.jobDir, { "spec.md": spec });
  assert.equal(await main(["hold", "001-export", "spec check"], s.ctx()), 0);
  assert.equal(await main(["approve", "001-export"], s.ctx()), 0);
}

test("approved check changes pass the gate with a note", async () => {
  const s = await readyJob({ "src/types.ts": "b\n", "factory/project.json": coreConfig({ test: "exit 0" }) });
  await specApproved(s, "# Spec\n## Check changes\n- `components.core.test` – exit 0 is the same, shorter\n");
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 0, lastJson(c).problems?.join("\n"));
  const decision = readFileSync(join(s.jobDir, "decision.md"), "utf8");
  assert.match(decision, /^VERDICT: APPROVE\n/);
  assert.ok(decision.includes('\nNote: check changes approved: `components.core.test`: "true" → "exit 0".\n'), decision);
});

test("an unapproved check change still needs the human, named with old and new", async () => {
  const s = await readyJob({ "src/types.ts": "b\n", "factory/project.json": coreConfig({ test: "exit 0" }, { ignore: ["**/*.md", "ui/**"] }) });
  await specApproved(s, "## Check changes\n- `components.core.test` – shorter\n");
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  const problems = lastJson(c).problems.filter((/** @type {string} */ p) => /ESCALATE/.test(p));
  assert.equal(problems.length, 1, lastJson(c).problems.join("\n"));
  assert.ok(problems[0].includes('`ignore`: ["**/*.md","**/*.mdx"] → ["**/*.md","ui/**"]'), problems[0]);
  assert.ok(!problems[0].includes("components.core.test"), problems[0]);
});

test("a tag named like main does not move the base: the gate still escalates the weakened key", async () => {
  const s = await readyJob({ "src/types.ts": "b\n", "factory/project.json": coreConfig({ test: "exit 0" }) });
  git(s.jobWt, "tag", "main", "HEAD");
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  assert.match(lastJson(c).problems.join("\n"), /`components\.core\.test`: "true" → "exit 0".*ESCALATE/);
});

test("an unapproved .gitattributes escalates; approved in the spec check it passes with a note", async () => {
  const s = await readyJob({ "src/types.ts": "b\n", "src/.gitattributes": "*.ts -diff\n" });
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  assert.match(lastJson(c).problems.join("\n"), /`gitattributes:src\/\.gitattributes`: none → added\).*ESCALATE/);
  await specApproved(s, "## Check changes\n- `gitattributes:src/.gitattributes` – generated files\n");
  const d = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], d), 0, lastJson(d).problems?.join("\n"));
  assert.ok(readFileSync(join(s.jobDir, "decision.md"), "utf8").includes("\nNote: check changes approved: `gitattributes:src/.gitattributes`: none → added.\n"));
});

test("a job that switches a paths lane to always escalates reviewers.security", async () => {
  const s = await startedJob({ config: REVIEW_CONFIG });
  commit(s.jobWt, { "src/types.ts": "b\n", "factory/project.json": JSON.stringify({ ...REVIEW_CONFIG,
    reviewers: { ...REVIEW_CONFIG.reviewers, security: { always: true } } }) });
  const c = s.ctx();
  await main(["gate", "001-export", "--json"], c);
  assert.match(lastJson(c).problems.join("\n"), /`reviewers\.security`.*ESCALATE/);
});

test("added checks give a note, no escalate", async () => {
  const s = await readyJob({ "src/types.ts": "b\n", "factory/project.json": coreConfig({ gate: ["true"] }) });
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 0, lastJson(c).problems?.join("\n"));
  assert.match(readFileSync(join(s.jobDir, "decision.md"), "utf8"), /\nNote: adds checks: components\.core\.gate\.\n/);
});

test("a job with Codex switched off: decision.md says the second opinion is missing", async () => {
  const s = await readyJob();
  useMixed(s);
  const file = join(s.repo, "factory/board.json");
  const b = JSON.parse(readFileSync(file, "utf8"));
  b.jobs[0].codexOff = true;
  writeFileSync(file, JSON.stringify(b));
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export"], c), 0, c.output.join("\n"));
  assert.match(readFileSync(join(s.jobDir, "decision.md"), "utf8"), /\nNote: Codex was switched off for this job: no second opinion\.\n/);
});

test("gate stores its pass with HEAD on the board; a gate that refuses takes it back", async () => {
  const s = await readyJob();
  writeFiles(s.jobDir, { "gate-decision.md": "old\n" });
  assert.equal(await main(["gate", "001-export"], s.ctx()), 0);
  assert.equal(s.board().jobs[0].gatePassed, git(s.jobWt, "rev-parse", "HEAD").trim());
  assert.ok(!existsSync(join(s.jobDir, "gate-decision.md")), "an earlier gate's file would hide that the approver has not decided");
  rmSync(join(s.jobDir, "follow-ups.md"));
  assert.equal(await main(["gate", "001-export"], s.ctx()), 3);
  assert.ok(!("gatePassed" in s.board().jobs[0]));
});

test("a check that was ended is no check; the untracked files it left are no uncommitted change (AC 9)", async () => {
  const s = await startedJob();
  commit(s.jobWt, { "src/types.ts": "b\n" });
  const head = git(s.jobWt, "rev-parse", "HEAD");
  // More than a real one has: nothing in it makes it a check.
  writeFiles(s.jobDir, { "partial-check-1.json": JSON.stringify({ n: 1, dir: s.jobWt, left: ["out.txt"], steps: [], ok: true, full: true, clean: true, head }) });
  writeFiles(s.jobWt, { "out.txt": "x\n", "mine.txt": "x\n" });
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  const problems = lastJson(c).problems.join("\n");
  assert.match(problems, /no check at HEAD yet: factory check 001-export/);
  assert.match(problems, /uncommitted changes: mine\.txt$/m);
});

test("no job may move the branches of staging: the gate refuses it also with the human's approval", async () => {
  const on = { mainBranch: "main", releaseBranch: "live" };
  const s = await readyJob({ "src/types.ts": "b\n", "factory/project.json": coreConfig({}, { mainBranch: "main", releaseBranch: null }) }, { config: { ...CONFIG, ...on } });
  patchJob(s, (j) => { j.approvedCheckChanges = ["releaseBranch", "mainBranch"]; });
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  assert.match(lastJson(c).problems.join("\n"), /no job may change releaseBranch in factory\/project\.json: the lead takes that back/);
});

test("modes AC13 the gate notes on the board that the human has not looked at what they see, and it stays there when they switch to standard", async () => {
  const s = await readyJob({ "ui/a.ts": "a\n" }, { config: { ...CONFIG, reviewers: { ui: { paths: ["ui/**"] } } } });
  setManager(s.repo);
  patchJob(s, (j) => { j.mode = "supervised"; });
  assert.equal(await main(["auto", "supervised"], s.ctx()), 0);
  const job = () => JSON.parse(readFileSync(join(s.repo, "factory/board.json"), "utf8")).jobs[0], gate = async () => {
    const c = s.ctx();
    assert.equal(await main(["gate", "001-export", "--json"], c), 0, c.output.join("\n"));
  };
  await gate();
  assert.equal(job().lookDue, true);
  assert.equal(await main(["auto", "standard"], s.ctx()), 0);
  assert.equal(await main(["approve", "001-export"], s.ctx()), 0);
  assert.deepEqual([job().stage, job().lookDue, job().lookedAt], ["merging", true, undefined]);
});
