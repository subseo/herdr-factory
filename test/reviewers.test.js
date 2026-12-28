import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { verdictOf, section, sameFollowUp } from "../src/review-files.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { REVIEW_CONFIG, startedJob, lastJson, setPicks, useMixed } from "./helpers/job-setup.js";
import { EXAMPLE } from "./helpers/fixtures.js";

test("verdictOf and section", () => {
  assert.equal(verdictOf("VERDICT: SKIPPED – diff only touches ui/src\n"), "SKIPPED");
  assert.equal(verdictOf("# Title\n\nVERDICT: changes\n"), "CHANGES");
  assert.equal(verdictOf("APPROVE\n\nall good"), "APPROVE");
  assert.equal(verdictOf(""), null);
  const md = "VERDICT: PASS\n\n## Polish\n- a.css – dup → merge\n\n## Follow-ups\n- x.rs – big → split\n  more text\n- y.rs – z → w\n\n## Spot check\n- AC1 ok\n";
  assert.deepEqual(section(md, "Follow-ups"), ["x.rs – big → split more text", "y.rs – z → w"]);
  assert.deepEqual(section("## Follow-ups\nNone.\n", "Follow-ups"), []);
});

test("section joins the lines after an item into it, until a blank line, an item or a heading (AC1)", () => {
  assert.deepEqual(
    section("## Follow-ups\n- Aus Runde 5: die\n  Ladefläche ist halb deckend,\n  kein Screenshot.\n- y.rs – z → w\n", "Follow-ups"),
    ["Aus Runde 5: die Ladefläche ist halb deckend, kein Screenshot.", "y.rs – z → w"],
  );
  assert.deepEqual(
    section("## Follow-ups\n- a.rs – one\nwrapped without indent\n\nA paragraph after a blank line\n- b.rs – two\n### Note\n  indented after a heading\n## Spot check\n- AC1 ok\n", "Follow-ups"),
    ["a.rs – one wrapped without indent", "b.rs – two"],
  );
  assert.deepEqual(section("## Follow-ups\nNone.\n", "Follow-ups"), []);
  assert.deepEqual(section("## Follow-ups\n- a\n  - b\n", "Follow-ups"), ["a", "b"]);
  // Only "#" to "######" followed by a space (or nothing) is a heading; "#1" continues the item.
  assert.deepEqual(section("## Follow-ups\n- a.rs – two causes\n#1 is the cause\n#\nafter an empty heading\n", "Follow-ups"),
    ["a.rs – two causes #1 is the cause"]);
});

test("AC1 section returns no items once a \"None.\" line was seen", () => {
  assert.deepEqual(section("## Follow-ups\nNone.\n- note a\n- note b\n", "Follow-ups"), []);
  assert.deepEqual(section("## Follow-ups\n- a.rs – one\nNone.\n- note b\n", "Follow-ups"), ["a.rs – one"]);
  assert.deepEqual(section("## Follow-ups\n  none.\n\n- note a\n## Spot check\n- AC1 ok\n", "Follow-ups"), []);
  assert.deepEqual(section("## Follow-ups\n- None.\n- note a\n", "Follow-ups"), []);
});

test("AC2 a non-bullet \"Notes:\" line ends the section", () => {
  assert.deepEqual(section("## Follow-ups\n- a.rs – one\nNotes:\n- note a\n", "Follow-ups"), ["a.rs – one"]);
  assert.deepEqual(section("## Follow-ups\n- a.rs – one\n\nNOTES: from the reviewer\n- note a\n", "Follow-ups"), ["a.rs – one"]);
  assert.deepEqual(section("## Follow-ups\nnotes: none of these are follow-ups\n- note a\n", "Follow-ups"), []);
  // A bullet that starts with "Notes:" is still an item.
  assert.deepEqual(section("## Follow-ups\n- Notes: a.rs – one\n", "Follow-ups"), ["Notes: a.rs – one"]);
});

test("sameFollowUp: same leading file, same code spans and 80% of the words (AC3)", () => {
  const a = "In den Chart-Screenshots (auch denen vor diesem Job) passen Zeitachse und gezeichnete Kerzen nicht zusammen: die Achsenbeschriftung steht bis zu zwei Stunden früher als die Kerzen. Ursache ist der Mock der Historie, nicht der Job-Code. → Einen Mock verwenden, der die Seiten an der Zeit schneidet.";
  const b = a.replace("auch denen vor", "auch den vor").replace("Mock der Historie", "Mock der Historie im e2e");
  const same = (/** @type {string} */ x, /** @type {string} */ y, /** @type {boolean} */ want) => {
    assert.equal(sameFollowUp(x, y), want, `${x} | ${y}`);
    assert.equal(sameFollowUp(y, x), want, `symmetric: ${y} | ${x}`);
  };
  same(a, b, true);
  same(a, "Der e2e-Mock schneidet die Historie nach Index statt nach Zeit; in den Screenshots laufen Zeitachse und Kerzen deshalb auseinander → einen zeitbasiert schneidenden Mock verwenden.", false);
  same("`src/a.js:10` – no index → add one", "`src/a.js:42` – no index → add one (review-code, round 2)", true);
  same("src/a.js:10 – no index → add one", "src/b.js:10 – no index → add one", false);
  same("Flaky: `pnpm test:ui` [ui test] failed once and passed on rerun", "Flaky: `pnpm e2e` [ui e2e] failed once and passed on rerun", false);
  same("db.rs – no index → add one", "db.rs – no retry → add one", false);
  same("api.rs – Retries  →  add Backoff", "`api.rs:3` – retries → add backoff", true);
  // A line range, an origin of the plan check or a check, and no leading file on either side.
  same("src/a.js:10-12 – no index → add one (review-plan)", "src/a.js – no index → add one (check-3)", true);
  same("src/a.js – no index → add one", "no index → add one in src/a.js", false);
  same("", "", true);
});

test("round 1: a CSS diff skips security with the reason, lists the choice in integration.md", async () => {
  const s = await startedJob({ config: EXAMPLE });
  commit(s.jobWt, { "ui/src/theme.css": "x" });
  writeFiles(s.jobDir, { "integration.md": "# Integration\n" });
  const c = s.ctx();
  assert.equal(await main(["reviewers", "001-export", "1", "--json"], c), 0);
  const r = lastJson(c);
  assert.deepEqual(r.picked, [{ key: "ux", agent: "factory-ux-reviewer" }, { key: "ui", agent: "factory-ui-reviewer" },
    { key: "code", agent: "factory-code-reviewer" }, { key: "architecture", agent: "factory-architect" }]);
  assert.equal(readFileSync(join(s.jobDir, "round-1/review-security.md"), "utf8"),
    "VERDICT: SKIPPED – no changed file matches crates/**, src-tauri/**\n");
  assert.match(readFileSync(join(s.jobDir, "integration.md"), "utf8"),
    /## Reviewers \(round 1\)\n- picked: ux, ui, code, architecture\n- skipped: security – no changed file matches/);
});

test("an existing review file is never overwritten; round 2 adds the reviewers new files need", async () => {
  const s = await startedJob({ config: EXAMPLE });
  commit(s.jobWt, { "ui/src/theme.css": "x" });
  writeFiles(s.jobDir, { "round-1/review-security.md": "VERDICT: PASS\n" });
  await main(["reviewers", "001-export", "1"], s.ctx());
  assert.equal(readFileSync(join(s.jobDir, "round-1/review-security.md"), "utf8"), "VERDICT: PASS\n");

  const t = await startedJob({ config: EXAMPLE });
  commit(t.jobWt, { "ui/src/theme.css": "x" });
  await main(["reviewers", "001-export", "1"], t.ctx());
  commit(t.jobWt, { "crates/core/src/lib.rs": "x" });
  const c = t.ctx();
  await main(["reviewers", "001-export", "2", "--json"], c);
  assert.deepEqual(lastJson(c).skipped.map((/** @type {any} */ x) => x.key), []);
});

test("a test-only UI diff skips ux and ui with the reason", async () => {
  const s = await startedJob({ config: EXAMPLE });
  commit(s.jobWt, { "ui/src/theme.test.ts": "x" });
  const c = s.ctx();
  await main(["reviewers", "001-export", "1", "--json"], c);
  assert.deepEqual(lastJson(c).picked.map((/** @type {any} */ p) => p.key), ["code", "architecture"]);
  assert.equal(readFileSync(join(s.jobDir, "round-1/review-ux.md"), "utf8"),
    "VERDICT: SKIPPED – only test files match ui/**, e2e/**\n");
});

test("an S job gets only the code reviewer", async () => {
  const s = await startedJob({ config: EXAMPLE });
  commit(s.jobWt, { "ui/src/theme.css": "x" });
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ size: "S" }) });
  const c = s.ctx();
  await main(["reviewers", "001-export", "1", "--json"], c);
  const r = lastJson(c);
  assert.deepEqual(r.picked.map((/** @type {any} */ p) => p.key), ["code"]);
  assert.deepEqual(r.skipped.map((/** @type {any} */ x) => x.key), ["security", "ux", "ui", "architecture"]);
  assert.match(readFileSync(join(s.jobDir, "round-1/review-ux.md"), "utf8"), /SKIPPED – small job/);
});

test("an S job also gets security when its paths match", async () => {
  const s = await startedJob({ config: EXAMPLE });
  commit(s.jobWt, { "crates/core/src/lib.rs": "x" });
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ size: "S" }) });
  const c = s.ctx();
  await main(["reviewers", "001-export", "1", "--json"], c);
  assert.deepEqual(lastJson(c).picked.map((/** @type {any} */ p) => p.key), ["security", "code"]);
});

test("running reviewers twice keeps one Reviewers block per round", async () => {
  const s = await startedJob({ config: EXAMPLE });
  commit(s.jobWt, { "ui/src/theme.css": "x" });
  writeFiles(s.jobDir, { "integration.md": "# Integration\n\n## Merges\n- t1\n" });
  await main(["reviewers", "001-export", "1"], s.ctx());
  await main(["reviewers", "001-export", "1"], s.ctx());
  const text = readFileSync(join(s.jobDir, "integration.md"), "utf8");
  assert.equal(text.match(/## Reviewers \(round 1\)/g)?.length, 1);
  assert.match(text, /^# Integration\n\n## Merges\n- t1\n/);
});

test("a lane is printed as extra lanes, to be named in every reviewer's message", async () => {
  const config = { ...EXAMPLE, lanes: { perf: { paths: ["src/engine/**"] } } };
  const s = await startedJob({ config });
  commit(s.jobWt, { "src/engine/a.ts": "x" });
  writeFiles(s.jobDir, { "integration.md": "# Integration\n" });
  const c = s.ctx();
  assert.equal(await main(["reviewers", "001-export", "1"], c), 0);
  assert.match(c.output.join("\n"), /extra lanes: perf – name them in every reviewer's message as "extra lanes: perf \(in addition to your own lane\)"/);
  assert.match(readFileSync(join(s.jobDir, "integration.md"), "utf8"), /\n- extra lanes: perf\n/);
});

/** The job's board picks (jobs[0].reviewerPicks). @param {{board: () => any}} s */
const boardPicks = (s) => s.board().jobs[0].reviewerPicks;
/** The keys of the JSON `picked`. @param {{output: string[]}} c */
const pickedKeys = (c) => lastJson(c).picked.map((/** @type {{key: string}} */ p) => p.key);

test("AC1 factory reviewers stores the round's picked lanes on the board", async () => {
  const s = await startedJob({ config: EXAMPLE });
  commit(s.jobWt, { "crates/core/src/lib.rs": "x" });
  const c = s.ctx();
  assert.equal(await main(["reviewers", "001-export", "1", "--json"], c), 0);
  assert.deepEqual(boardPicks(s), { 1: ["security", "code", "architecture"] });
  assert.deepEqual(boardPicks(s)["1"], pickedKeys(c));

  commit(s.jobWt, { "ui/src/theme.css": "x" });
  const d = s.ctx();
  assert.equal(await main(["reviewers", "001-export", "2", "--json"], d), 0);
  assert.deepEqual(boardPicks(s), { 1: ["security", "code", "architecture"], 2: pickedKeys(d) });

  const t = await startedJob({ config: EXAMPLE });
  commit(t.jobWt, { "ui/src/theme.css": "x" });
  writeFiles(t.jobDir, { "status/lead.json": JSON.stringify({ size: "S" }) });
  assert.equal(await main(["reviewers", "001-export", "1"], t.ctx()), 0);
  assert.deepEqual(boardPicks(t), { 1: ["code"] });
});

test("AC2 a rerun replaces only that round's board picks; every other board field stays", async () => {
  const s = await startedJob({ config: EXAMPLE });
  commit(s.jobWt, { "ui/src/theme.css": "x" });
  const file = join(s.repo, "factory/board.json");
  const b = s.board();
  Object.assign(b.jobs[0], { reviewerPicks: { 1: ["security"], 2: ["code"] }, x: 1 });
  writeFileSync(file, JSON.stringify(b, null, 2));
  const c = s.ctx();
  assert.equal(await main(["reviewers", "001-export", "1", "--json"], c), 0);
  assert.deepEqual(boardPicks(s), { 1: pickedKeys(c), 2: ["code"] });
  assert.deepEqual(pickedKeys(c), ["ux", "ui", "code", "architecture"]);
  assert.equal(s.board().jobs[0].x, 1);
  assert.equal(readFileSync(join(s.jobDir, "integration.md"), "utf8").match(/## Reviewers \(round 1\)/g)?.length, 1);
});

test("AC6 round 2 carries over the board's round-1 picks, not the round-1 files", async () => {
  const s = await startedJob({ config: EXAMPLE });
  commit(s.jobWt, { "ui/src/theme.css": "x" });
  setPicks(s.repo, "001-export", 1, ["security", "code", "architecture"]);
  writeFiles(s.jobDir, { "round-1/review-security.md": "VERDICT: SKIPPED – x\n" });
  const c = s.ctx();
  assert.equal(await main(["reviewers", "001-export", "2", "--json"], c), 0);
  assert.deepEqual(pickedKeys(c), ["security", "ux", "ui", "code", "architecture"]);

  // A round-1 PASS file of a lane the board's round 1 did not pick adds nothing.
  const t = await startedJob({ config: EXAMPLE });
  commit(t.jobWt, { "ui/src/theme.css": "x" });
  setPicks(t.repo, "001-export", 1, ["code", "architecture"]);
  writeFiles(t.jobDir, { "round-1/review-security.md": "VERDICT: PASS\n" });
  const d = t.ctx();
  assert.equal(await main(["reviewers", "001-export", "2", "--json"], d), 0);
  assert.deepEqual(lastJson(d).skipped, [{ key: "security", why: "no changed file matches crates/**, src-tauri/**" }]);

  // No round-1 picks on the board: no carry-over, whatever the files say.
  const u = await startedJob({ config: EXAMPLE });
  commit(u.jobWt, { "ui/src/theme.css": "x" });
  writeFiles(u.jobDir, { "round-1/review-security.md": "VERDICT: PASS\n" });
  const e = u.ctx();
  assert.equal(await main(["reviewers", "001-export", "2", "--json"], e), 0);
  assert.deepEqual(lastJson(e).skipped, [{ key: "security", why: "no changed file matches crates/**, src-tauri/**" }]);
});

// Rounds 2+ run only the lanes that are affected (reviewerHeads).

/** Security on src, ui on ui, code and architecture always; no ux reviewer. */
const LANE_CONFIG = { version: 1, components: { core: { paths: ["src/**"], test: "true" }, ui: { paths: ["ui/**"], test: "true" } },
  reviewers: { security: { paths: ["src/**"] }, ui: { paths: ["ui/**"] }, code: { always: true }, architecture: { always: true } } };
const SPOT = "## Spot check\n- AC1: broke it, test failed\n";
/** Runs factory reviewers for round `n`, then writes `verdicts` (key → PASS|CHANGES; default PASS)
 *  for every picked reviewer. @param {{ctx: () => any, jobDir: string}} s @param {number} n
 *  @param {Record<string, string>} [verdicts] @returns {Promise<string[]>} the picked keys */
async function round(s, n, verdicts = {}) {
  const c = s.ctx();
  assert.equal(await main(["reviewers", "001-export", String(n), "--json"], c), 0);
  const keys = pickedKeys(c);
  writeFiles(s.jobDir, Object.fromEntries(keys.map((/** @type {string} */ k) =>
    [`round-${n}/review-${k}.md`, `VERDICT: ${verdicts[k] ?? "PASS"}\n${k === "code" ? `\n${SPOT}` : ""}`])));
  return keys;
}

test("reviewers stores the head of each round", async () => {
  const s = await startedJob({ config: LANE_CONFIG });
  commit(s.jobWt, { "src/a.ts": "x\n" });
  await round(s, 1);
  const h1 = git(s.jobWt, "rev-parse", "HEAD");
  assert.deepEqual(s.board().jobs[0].reviewerHeads, { 1: h1 });
  commit(s.jobWt, { "src/a.ts": "y\n" });
  await round(s, 2);
  const h2 = git(s.jobWt, "rev-parse", "HEAD");
  assert.deepEqual(s.board().jobs[0].reviewerHeads, { 1: h1, 2: h2 });
  // A rerun keeps the round's head: its review files stay, so the commits after it still count.
  commit(s.jobWt, { "src/a.ts": "z\n" });
  await round(s, 2);
  assert.deepEqual(s.board().jobs[0].reviewerHeads, { 1: h1, 2: h2 });
});

test("a lane with always and paths comes back when the new commits touch its paths", async () => {
  const config = { ...LANE_CONFIG, reviewers: { ...LANE_CONFIG.reviewers, architecture: { always: true, paths: ["src/**"] } } };
  const s = await startedJob({ config });
  commit(s.jobWt, { "src/a.ts": "x\n" });
  assert.deepEqual(await round(s, 1), ["security", "code", "architecture"]);
  commit(s.jobWt, { "ui/a.css": "x\n" });
  assert.deepEqual(await round(s, 2), ["ui", "code"]);
  commit(s.jobWt, { "src/a.ts": "y\n" });
  assert.deepEqual(await round(s, 3), ["security", "code", "architecture"]);
});

test("round 2 runs the lanes with CHANGES, code and the lanes the new commits touch", async () => {
  const s = await startedJob({ config: LANE_CONFIG });
  commit(s.jobWt, { "src/a.ts": "x\n" });
  assert.deepEqual(await round(s, 1, { security: "CHANGES" }), ["security", "code", "architecture"]);
  commit(s.jobWt, { "src/a.ts": "fixed\n" });
  const c = s.ctx();
  assert.equal(await main(["reviewers", "001-export", "2", "--json"], c), 0);
  assert.deepEqual(pickedKeys(c), ["security", "code"]);
  assert.deepEqual(lastJson(c).skipped.find((/** @type {{key: string}} */ x) => x.key === "architecture"),
    { key: "architecture", why: "PASS in round 1; the commits since do not touch it" });
  assert.match(readFileSync(join(s.jobDir, "round-2/review-architecture.md"), "utf8"), /^VERDICT: SKIPPED – PASS in round 1/);
  assert.deepEqual(boardPicks(s)["2"], ["security", "code"]);

  // A CHANGES lane whose paths the fix leaves alone still runs again.
  const t = await startedJob({ config: LANE_CONFIG });
  commit(t.jobWt, { "src/a.ts": "x\n", "ui/a.css": "x\n" });
  assert.deepEqual(await round(t, 1, { ui: "CHANGES" }), ["security", "ui", "code", "architecture"]);
  commit(t.jobWt, { "README.md": "fixed\n" });
  assert.deepEqual(await round(t, 2), ["ui", "code"]);
});

test("round 2 without CHANGES picks code and the lanes the new commits touch", async () => {
  const s = await startedJob({ config: LANE_CONFIG });
  commit(s.jobWt, { "src/a.ts": "x\n" });
  assert.deepEqual(await round(s, 1), ["security", "code", "architecture"]);
  commit(s.jobWt, { "ui/a.css": "x\n" });
  assert.deepEqual(await round(s, 2), ["ui", "code"]);
  // Nothing new since round 2: round 3 is the code reviewer alone.
  assert.deepEqual(await round(s, 3), ["code"]);
});

test("round 2 after factory job rebase picks only the lanes of the job's own commits", async () => {
  const s = await startedJob({ config: LANE_CONFIG });
  commit(s.jobWt, { "src/a.ts": "x\n" });
  assert.deepEqual(await round(s, 1), ["security", "code", "architecture"]);
  commit(s.repo, { "ui/x.css": "main\n" });
  assert.equal(await main(["job", "rebase", "001-export"], s.ctx()), 0);
  commit(s.jobWt, { "src/a.ts": "y\n" });
  assert.deepEqual(await round(s, 2), ["security", "code"]);
});

test("round 2 runs a lane round 1 did not pick when its round 1 file says CHANGES", async () => {
  const s = await startedJob({ config: LANE_CONFIG });
  commit(s.jobWt, { "src/a.ts": "x\n" });
  assert.deepEqual(await round(s, 1), ["security", "code", "architecture"]);
  writeFiles(s.jobDir, { "round-1/review-ui.md": "VERDICT: CHANGES\n" });
  commit(s.jobWt, { "README.md": "x\n" });
  assert.deepEqual(await round(s, 2), ["ui", "code"]);
});

test("round 2 runs a lane round 1 picked again when its review is missing or not PASS", async () => {
  const s = await startedJob({ config: LANE_CONFIG });
  commit(s.jobWt, { "src/a.ts": "x\n" });
  assert.equal(await main(["reviewers", "001-export", "1"], s.ctx()), 0);
  writeFiles(s.jobDir, { "round-1/review-code.md": `VERDICT: PASS\n\n${SPOT}`, "round-1/review-security.md": "VERDICT: SKIPPED – x\n" });
  commit(s.jobWt, { "README.md": "x\n" });
  assert.deepEqual(await round(s, 2), ["security", "code", "architecture"]);
});

test("round 2 falls back to every lane when round 1's head is unknown or not in the branch", async () => {
  for (const head of ["0".repeat(40), "not a sha", null]) {
    const s = await startedJob({ config: LANE_CONFIG });
    commit(s.jobWt, { "src/a.ts": "x\n" });
    await round(s, 1);
    const b = s.board();
    if (head === null) delete b.jobs[0].reviewerHeads;
    else b.jobs[0].reviewerHeads = { 1: head };
    writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b, null, 2));
    commit(s.jobWt, { "README.md": "x\n" });
    assert.deepEqual(await round(s, 2), ["security", "code", "architecture"], String(head));
  }
  // A head from before a rewrite of the branch (not an ancestor of HEAD) counts as unknown.
  const t = await startedJob({ config: LANE_CONFIG });
  commit(t.jobWt, { "src/a.ts": "x\n" });
  await round(t, 1);
  git(t.jobWt, "commit", "-q", "--amend", "-m", "rewritten");
  commit(t.jobWt, { "README.md": "x\n" });
  assert.deepEqual(await round(t, 2), ["security", "code", "architecture"]);
});

test("round 2 keeps fix-finding lanes and the design ui pick", async () => {
  const s = await startedJob({ config: LANE_CONFIG });
  const b = s.board();
  Object.assign(b.jobs[0], { design: true, designPick: "B" });
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b, null, 2));
  commit(s.jobWt, { "src/a.ts": "x\n" });
  assert.deepEqual(await round(s, 1), ["security", "ui", "code", "architecture"]);
  commit(s.jobWt, { "README.md": "x\n" });
  assert.deepEqual(await round(s, 2), ["ui", "code"]);
});

// ---------- mixed preset: reviewers on Codex ----------

test("mixed preset: the round names the start command of its codex reviewers", async () => {
  const s = await startedJob({ config: REVIEW_CONFIG });
  useMixed(s);
  commit(s.jobWt, { "src/types.ts": "b\n" });
  const c = s.ctx();
  assert.equal(await main(["reviewers", "001-export", "1"], c), 0, c.errors.join("\n"));
  const text = c.output.at(-1) ?? "";
  assert.match(text, /^round 1: start factory-security-reviewer, factory-code-reviewer, factory-architect\n/);
  assert.ok(text.endsWith("\n  codex: factory agent start 001-export security-reviewer code-reviewer architecture-reviewer --round 1\n  subagents: none"), text);
  const j = s.ctx();
  await main(["reviewers", "001-export", "1", "--json"], j);
  assert.deepEqual(lastJson(j).picked.at(-1), { key: "architecture", agent: "factory-architect", role: "architecture-reviewer", codex: true });
  assert.deepEqual(s.board().jobs[0].reviewerNotes, { 1: { lanes: [], fix: [], design: false } });
});

test("mixed preset: only some reviewers on Codex, the others stay subagents", async () => {
  const s = await startedJob({ config: REVIEW_CONFIG });
  useMixed(s, { presets: { Half: { harness: "claude", codex: { models: { "code-reviewer": "gpt-x" } } } } });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  const c = s.ctx();
  await main(["reviewers", "001-export", "1"], c);
  assert.ok(c.output.at(-1)?.endsWith("\n  codex: factory agent start 001-export code-reviewer --round 1\n  subagents: factory-security-reviewer, factory-architect"), c.output.at(-1));
});

test("a job without a codex block prints no codex line and the picks as before", async () => {
  const s = await startedJob({ config: REVIEW_CONFIG });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  const c = s.ctx();
  await main(["reviewers", "001-export", "1"], c);
  assert.doesNotMatch(c.output.at(-1) ?? "", /codex|subagents/);
});

test("mixed preset gone from presets.json: exit 3 before anything is written", async () => {
  const s = await startedJob({ config: REVIEW_CONFIG });
  useMixed(s);
  writeFiles(s.home, { ".config/factory/presets.json": '{"presets":{}}' });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  const c = s.ctx();
  assert.equal(await main(["reviewers", "001-export", "1"], c), 3);
  assert.match(c.errors.join("\n"), /uses preset "Claude \+ Codex", which is not in/);
  assert.equal(s.board().jobs[0].reviewerPicks, undefined);
});

test("AC5 a file moved out of the paths of security still picks security", async () => {
  const s = await startedJob({ config: REVIEW_CONFIG, files: { "src/auth/login.ts": "a\nb\nc\n" } });
  writeFiles(s.jobWt, { "ui/.keep": "" });
  git(s.jobWt, "mv", "src/auth/login.ts", "ui/login.ts");
  git(s.jobWt, "commit", "-qam", "move");
  const c = s.ctx();
  assert.equal(await main(["reviewers", "001-export", "1", "--json"], c), 0);
  assert.ok(lastJson(c).picked.some((/** @type {{key: string}} */ p) => p.key === "security"), c.output.join("\n"));
});
