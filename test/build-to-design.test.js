import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { hasChosen, keepChosen, pickState } from "../src/design-chosen.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { CONFIG, startedJob, lastJson, setPicks } from "./helpers/job-setup.js";

const PICKED = "Picked: B\n\n# B · Big digits\n";
const WAIVED = "Picked: none (the human waived the design)\n";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
const UI_LINE = "  ui: design job – the factory-ui-reviewer compares JOB/screenshots/ with JOB/design/chosen.png";
const BLOCK_LINE = "- design: ui compares JOB/screenshots/ with JOB/design/chosen.png";

/** A job object as on the board, only the fields pickState reads. @param {Record<string, unknown>} over */
const job = (over) => /** @type {import("../src/board.js").Job} */ (/** @type {unknown} */ ({ id: "001-export", ...over }));

/** A fresh design dir with the given files. @param {Record<string, string>} files */
function designDir(files = {}) {
  const dir = join(mkdtempSync(join(tmpdir(), "fx-design-")), "design");
  mkdirSync(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

/** Sets fields of job 001-export on the board. @param {{repo: string, board: () => any}} s @param {Record<string, unknown>} fields */
function setJob(s, fields) {
  const b = s.board();
  Object.assign(b.jobs[0], fields);
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
}

test("022 AC5 pickState: not a design job → null", () => {
  assert.equal(pickState(job({})), null);
  assert.equal(pickState(job({ design: false, designPick: "B" })), null);
});

test("022 AC5 pickState: a design job without designPick is missing (it reads no file; AC6 and AC7 show chosen.md never counts)", () => {
  assert.equal(pickState(job({ design: true })), "missing");
});

test("022 AC5 pickState: only designPick decides; a value that is neither none nor a letter is missing", () => {
  assert.equal(pickState(job({ design: true, designPick: "B" })), "picked");
  assert.equal(pickState(job({ design: true, designPick: "none" })), "waived");
  assert.equal(pickState(job({ design: true, designPick: "b" })), "missing");
  assert.equal(pickState(job({ design: true, designPick: null })), "missing");
  assert.equal(pickState.length, 1, "no folder parameter");
});

test("AC1 hasChosen and keepChosen take only regular files", async () => {
  const dir = designDir({ "chosen.html": "<p>B</p>", "chosen.md": PICKED, "other.txt": "x" });
  writeFileSync(join(dir, "chosen.png"), PNG);
  assert.equal(await hasChosen(dir), true);
  const dest = join(designDir(), "kept");
  assert.deepEqual(await keepChosen(dir, dest), { kept: ["chosen.html", "chosen.png", "chosen.md"], skipped: [] });
  assert.deepEqual(readFileSync(join(dest, "chosen.png")), PNG);
  assert.equal(existsSync(join(dest, "other.txt")), false);

  const link = designDir({ "chosen.md": WAIVED, "real.png": "x" });
  symlinkSync(join(link, "real.png"), join(link, "chosen.png"));
  const dest2 = join(designDir(), "kept");
  assert.deepEqual(await keepChosen(link, dest2), { kept: ["chosen.md"], skipped: ["chosen.png"] });
  assert.equal(existsSync(join(dest2, "chosen.png")), false);

  const hard = designDir({ "chosen.html": "<p>B</p>", "outside.md": "secret" });
  linkSync(join(hard, "outside.md"), join(hard, "chosen.md"));
  const dest4 = join(designDir(), "kept");
  assert.deepEqual(await keepChosen(hard, dest4), { kept: ["chosen.html"], skipped: ["chosen.md"] });
  assert.equal(existsSync(join(dest4, "chosen.md")), false);

  const none = designDir();
  const dest3 = join(none, "kept");
  assert.deepEqual(await keepChosen(join(none, "missing"), dest3), { kept: [], skipped: [] });
  assert.equal(existsSync(dest3), false, "dest is created only when a file is copied");
  assert.equal(await hasChosen(none), false);
});

// AC2: reviewers code and architecture always, ui only on ui/**; the diff changes only src/a.js.
const REVIEWERS = { code: { always: true }, architecture: { always: true }, ui: { paths: ["ui/**"] } };

/** @param {{design?: Record<string, unknown>, ui?: boolean, chosen?: string}} [opts] */
async function reviewersJob({ design, ui = true, chosen } = {}) {
  const reviewers = ui ? REVIEWERS : { code: REVIEWERS.code, architecture: REVIEWERS.architecture };
  const s = await startedJob({ config: { ...CONFIG, reviewers } });
  commit(s.jobWt, { "src/a.js": "x\n" });
  writeFiles(s.jobDir, { "integration.md": "# Integration\n" });
  if (design) setJob(s, design);
  if (chosen !== undefined) writeFiles(s.jobDir, { "design/chosen.md": chosen });
  return s;
}

/** Runs reviewers round 1 in text and in --json. @param {Awaited<ReturnType<typeof startedJob>>} s */
async function runReviewers(s) {
  const t = s.ctx();
  assert.equal(await main(["reviewers", "001-export", "1"], t), 0);
  const j = s.ctx();
  assert.equal(await main(["reviewers", "001-export", "1", "--json"], j), 0);
  return { text: t.output.join("\n").split("\n"), json: lastJson(j), integration: readFileSync(join(s.jobDir, "integration.md"), "utf8") };
}

test("AC2 reviewers picks ui for a design job with a real pick, whatever the diff (022 AC6: from designPick, no JOB/design/)", async () => {
  const s = await reviewersJob({ design: { design: true, designPick: "B" } });
  assert.equal(existsSync(join(s.jobDir, "design")), false);
  const { text, json, integration } = await runReviewers(s);
  assert.deepEqual(json.picked.find((/** @type {any} */ p) => p.key === "ui"), { key: "ui", agent: "factory-ui-reviewer" });
  assert.equal(json.skipped.some((/** @type {any} */ x) => x.key === "ui"), false);
  assert.equal(json.design, "picked");
  assert.equal(existsSync(join(s.jobDir, "round-1/review-ui.md")), false);
  assert.match(text[0], /^round 1: start .*factory-ui-reviewer/);
  assert.equal(text[1], UI_LINE);
  assert.match(integration, new RegExp(`## Reviewers \\(round 1\\)\\n- picked: ui, code, architecture\\n${BLOCK_LINE}\\n- skipped: `));
  assert.equal(integration.split(BLOCK_LINE).length, 2, "one design line after a rerun");
});

test("AC2 reviewers picks ui for a real pick also when project.json has no ui reviewer", async () => {
  const s = await reviewersJob({ design: { design: true, designPick: "B" }, ui: false });
  const { text, json } = await runReviewers(s);
  assert.deepEqual(json.picked.map((/** @type {any} */ p) => p.key), ["ui", "code", "architecture"]);
  assert.equal(json.skipped.some((/** @type {any} */ x) => x.key === "ui"), false);
  assert.equal(text[1], UI_LINE);
  assert.equal(existsSync(join(s.jobDir, "round-1/review-ui.md")), false);
});

test("AC2 reviewers with a waived design skips ui as for any job (022 AC6: designPick none)", async () => {
  const s = await reviewersJob({ design: { design: true, designPick: "none" } });
  const { text, json, integration } = await runReviewers(s);
  assert.equal(json.design, "waived");
  assert.deepEqual(json.picked.map((/** @type {any} */ p) => p.key), ["code", "architecture"]);
  assert.equal(readFileSync(join(s.jobDir, "round-1/review-ui.md"), "utf8"), "VERDICT: SKIPPED – no changed file matches ui/**\n");
  assert.equal(text.some((l) => l.includes("design")), false);
  assert.equal(integration.includes("- design:"), false);
});

test("022 AC6 reviewers: a design job without designPick is missing, a chosen.md saying B picks no ui", async () => {
  const s = await reviewersJob({ design: { design: true }, chosen: PICKED });
  const { text, json, integration } = await runReviewers(s);
  assert.equal(json.design, "missing");
  assert.deepEqual(json.picked.map((/** @type {any} */ p) => p.key), ["code", "architecture"]);
  assert.equal(readFileSync(join(s.jobDir, "round-1/review-ui.md"), "utf8"), "VERDICT: SKIPPED – no changed file matches ui/**\n");
  assert.equal(text.includes(UI_LINE), false);
  assert.equal(integration.includes("- design:"), false);
});

test("AC2 reviewers for a job without design: output and files as today", async () => {
  const s = await reviewersJob({ chosen: PICKED });
  const { text, json, integration } = await runReviewers(s);
  assert.equal(json.design, null);
  assert.deepEqual(json.picked.map((/** @type {any} */ p) => p.key), ["code", "architecture"]);
  assert.equal(text[0], "round 1: start factory-code-reviewer, factory-architect");
  assert.equal(text.some((l) => l.includes("design")), false);
  assert.equal(integration.includes("- design:"), false);
  assert.equal(readFileSync(join(s.jobDir, "round-1/review-ui.md"), "utf8"), "VERDICT: SKIPPED – no changed file matches ui/**\n");
});

// AC3: a job that passes the gate today, then one change.
const REVIEWS = { security: "SKIPPED – no match", ux: "PASS", ui: "PASS", code: "PASS", architecture: "PASS" };
const SPOT = "## Spot check\n- AC1: broke it, test failed\n";
const UI_SKIPPED = "round-1: review-ui.md is SKIPPED, but 001-export builds to the picked artboard: "
  + "run the factory-ui-reviewer for round 1 (it compares JOB/screenshots/ with JOB/design/chosen.png)";
const NO_PICK = "001-export is a design job and has no pick on the board: "
  + "tell the manager – the pick comes only from factory approve 001-export --design <v|none>";
const NO_CHOSEN = "001-export is a design job and JOB/design/chosen.md is missing: "
  + "tell the manager – the pick comes only from factory approve 001-export --design <v>";

/** @param {{design?: Record<string, unknown>, chosen?: string, ui?: string}} [opts] */
async function gateJob({ design, chosen, ui = "PASS" } = {}) {
  const s = await startedJob();
  commit(s.jobWt, { "src/types.ts": "b\n" });
  await main(["check", "001-export", "--full"], s.ctx());
  const reviews = { ...REVIEWS, ui };
  writeFiles(s.jobDir, { "follow-ups.md": "None.\n",
    ...Object.fromEntries(Object.entries(reviews).map(([k, v]) => [`round-1/review-${k}.md`, v === "PASS" && k === "code" ? `VERDICT: PASS\n\n${SPOT}` : `VERDICT: ${v}\n`])) });
  // The board picks factory reviewers would have set: every lane the round did not SKIP.
  setPicks(s.repo, "001-export", 1, Object.keys(reviews).filter((k) => !reviews[/** @type {keyof typeof reviews} */ (k)].startsWith("SKIPPED")));
  if (design) setJob(s, design);
  if (chosen !== undefined) writeFiles(s.jobDir, { "design/chosen.md": chosen });
  return s;
}

/** @param {Awaited<ReturnType<typeof startedJob>>} s */
async function gate(s) {
  const c = s.ctx();
  const code = await main(["gate", "001-export", "--json"], c);
  return { code, json: lastJson(c), decision: join(s.jobDir, "decision.md") };
}

test("AC3 gate refuses a SKIPPED ui review of a design job with a real pick", async () => {
  const s = await gateJob({ design: { design: true, designPick: "B" }, chosen: PICKED, ui: "SKIPPED – no match" });
  const r = await gate(s);
  assert.equal(r.code, 3);
  assert.deepEqual(r.json.problems, [UI_SKIPPED]);
  assert.equal(existsSync(r.decision), false);
  const t = s.ctx();
  assert.equal(await main(["gate", "001-export"], t), 3);
  assert.deepEqual(t.output.join("\n").split("\n"), ["gate: not yet (1)", `  - ${UI_SKIPPED}`]);
});

test("AC3 gate approves a design job with a real pick and a passing ui review", async () => {
  const r = await gate(await gateJob({ design: { design: true, designPick: "B" }, chosen: PICKED }));
  assert.equal(r.code, 0);
  assert.match(readFileSync(r.decision, "utf8"), /^VERDICT: APPROVE\n/);
});

test("022 AC7 gate refuses a design job without designPick, whatever chosen.md says", async () => {
  for (const chosen of [WAIVED, PICKED]) {
    const r = await gate(await gateJob({ design: { design: true }, chosen }));
    assert.equal(r.code, 3, chosen);
    assert.deepEqual(r.json.problems, [NO_PICK]);
    assert.equal(existsSync(r.decision), false);
  }
});

test("AC3 gate refuses a picked design job without a regular JOB/design/chosen.md", async () => {
  const r = await gate(await gateJob({ design: { design: true, designPick: "B" } }));
  assert.equal(r.code, 3);
  assert.deepEqual(r.json.problems, [NO_CHOSEN]);
  assert.equal(existsSync(r.decision), false);
  // A chosen.md that is a symlink is no pick either.
  const s = await gateJob({ design: { design: true, designPick: "B" } });
  writeFiles(s.home, { "elsewhere.md": PICKED });
  mkdirSync(join(s.jobDir, "design"));
  symlinkSync(join(s.home, "elsewhere.md"), join(s.jobDir, "design/chosen.md"));
  const l = await gate(s);
  assert.equal(l.code, 3);
  assert.deepEqual(l.json.problems, [NO_CHOSEN]);
});

test("022 AC7 gate refuses a picked design job whose JOB/design or JOB is linked", async () => {
  const s = await gateJob({ design: { design: true, designPick: "B" } });
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  writeFileSync(join(out, "chosen.md"), PICKED);
  symlinkSync(out, join(s.jobDir, "design"));
  const r = await gate(s);
  assert.equal(r.code, 3);
  assert.deepEqual(r.json.problems, [NO_CHOSEN]);
  assert.equal(existsSync(r.decision), false);

  const j = await gateJob({ design: { design: true, designPick: "B" }, chosen: PICKED });
  const out2 = mkdtempSync(join(tmpdir(), "fx-out-"));
  renameSync(j.jobDir, join(out2, "job"));
  symlinkSync(join(out2, "job"), j.jobDir);
  const rj = await gate(j);
  assert.equal(rj.code, 3);
  assert.deepEqual(rj.json.problems, [NO_CHOSEN]);
  assert.equal(existsSync(rj.decision), false);
});

test("026 AC5 gate refuses a picked design job whose factory/jobs is linked, with a regular chosen.md in it", async () => {
  const s = await gateJob({ design: { design: true, designPick: "B" }, chosen: PICKED });
  const jobs = join(s.repo, "factory/jobs");
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  renameSync(jobs, join(out, "jobs"));
  symlinkSync(join(out, "jobs"), jobs);
  assert.ok(lstatSync(join(out, "jobs/001-export/design/chosen.md")).isFile());
  const r = await gate(s);
  assert.equal(r.code, 3);
  assert.deepEqual(r.json.problems, [NO_CHOSEN]);
  assert.equal(existsSync(r.decision), false);
});

test("AC3 gate passes a waived design and a job without design with a SKIPPED ui review", async () => {
  for (const s of [await gateJob({ design: { design: true, designPick: "none" }, ui: "SKIPPED – no match" }),
    await gateJob({ design: { design: true, designPick: "none" }, chosen: WAIVED, ui: "SKIPPED – no match" }),
    await gateJob({ chosen: PICKED, ui: "SKIPPED – no match" })]) {
    const r = await gate(s);
    assert.equal(r.code, 0, JSON.stringify(r.json.problems));
    assert.match(readFileSync(r.decision, "utf8"), /^VERDICT: APPROVE\n/);
  }
});

// AC4: a job in the merge queue that factory merge merges today.
const GITIGNORE = { "factory/.gitignore": "jobs/\nboard.json\nlog/\n*.lock\n" };
const TODAY = ["factory/backlog.md", "factory/history/001-export/decision.md", "factory/history/001-export/follow-ups.md",
  "factory/history/001-export/plan.md", "factory/history/001-export/spec.md"];
const KEPT = "factory/history/001-export/design";

async function mergeJob() {
  const s = await startedJob({ files: GITIGNORE });
  commit(s.jobWt, { "src/types.ts": "b\n" }, "types");
  await main(["check", "001-export", "--full"], s.ctx());
  writeFiles(s.jobDir, { "spec.md": "spec", "decision.md": "APPROVE", "follow-ups.md": "- a.rs – x → y (review-code, round 1)\n" });
  setJob(s, { stage: "merge-queue", design: true });
  const b = s.board();
  b.mergeQueue = ["001-export"];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  return s;
}

/** @param {string} repo */
const commitFiles = (repo) => git(repo, "show", "--name-only", "--format=", "HEAD").split("\n").sort();

test("AC4 merge keeps chosen.html, chosen.png and chosen.md in the history, in the merge commit", async () => {
  const s = await mergeJob();
  writeFiles(s.jobDir, { "design/chosen.html": "<p>B</p>\n", "design/chosen.md": PICKED, "design/B.html": "<p>B</p>\n" });
  writeFileSync(join(s.jobDir, "design/chosen.png"), PNG);
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  assert.deepEqual(lastJson(c).design, ["chosen.html", "chosen.png", "chosen.md"]);
  assert.deepEqual(lastJson(c).warnings, []);
  assert.equal(readFileSync(join(s.repo, KEPT, "chosen.html"), "utf8"), "<p>B</p>\n");
  assert.deepEqual(readFileSync(join(s.repo, KEPT, "chosen.png")), PNG);
  assert.equal(readFileSync(join(s.repo, KEPT, "chosen.md"), "utf8"), PICKED);
  assert.equal(existsSync(join(s.repo, KEPT, "B.html")), false);
  assert.deepEqual(commitFiles(s.repo), [...TODAY, `${KEPT}/chosen.html`, `${KEPT}/chosen.md`, `${KEPT}/chosen.png`].sort());
  assert.equal(git(s.repo, "rev-list", "--count", "--merges", "HEAD"), "1");
});

test("AC4 merge keeps the waiver's chosen.md alone", async () => {
  const s = await mergeJob();
  writeFiles(s.jobDir, { "design/chosen.md": WAIVED });
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  assert.deepEqual(lastJson(c).design, ["chosen.md"]);
  assert.equal(readFileSync(join(s.repo, KEPT, "chosen.md"), "utf8"), WAIVED);
  assert.equal(existsSync(join(s.repo, KEPT, "chosen.html")), false);
  assert.equal(existsSync(join(s.repo, KEPT, "chosen.png")), false);
});

test("AC4 merge without JOB/design/ commits the same files as today", async () => {
  const s = await mergeJob();
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  assert.deepEqual(lastJson(c).design, []);
  assert.equal(lastJson(c).warnings.some((/** @type {string} */ w) => w.includes("JOB/design")), false);
  assert.equal(existsSync(join(s.repo, KEPT)), false);
  assert.deepEqual(commitFiles(s.repo), TODAY);
});

test("022 AC4 merge keeps nothing from a linked JOB/design and warns", async () => {
  const warning = "JOB/design is not a real folder (a symlink, file or FIFO): chosen.* not kept in factory/history/001-export/design/";
  for (const json of [true, false]) {
    const s = await mergeJob();
    const out = mkdtempSync(join(tmpdir(), "fx-out-"));
    writeFileSync(join(out, "chosen.html"), "<p>B</p>\n");
    writeFileSync(join(out, "chosen.png"), PNG);
    writeFileSync(join(out, "chosen.md"), PICKED);
    symlinkSync(out, join(s.jobDir, "design"));
    const c = s.ctx();
    assert.equal(await main(["merge", "001-export", ...(json ? ["--json"] : [])], c), 0, c.errors.join("\n"));
    assert.equal(s.board().jobs[0].stage, "merged");
    assert.equal(existsSync(join(s.repo, KEPT)), false);
    assert.deepEqual(commitFiles(s.repo), TODAY);
    if (json) {
      assert.deepEqual(lastJson(c).design, []);
      assert.ok(lastJson(c).warnings.includes(warning), JSON.stringify(lastJson(c).warnings));
    } else assert.ok(c.output.join("\n").split("\n").includes(`warning: ${warning}`), c.output.join("\n"));
  }
});

test("AC4 merge never copies a chosen.png that is a symlink and warns", async () => {
  const warning = "warning: JOB/design/chosen.png is not a plain file (a symlink, hard link, folder or FIFO): not kept in factory/history/001-export/design/";
  for (const json of [false, true]) {
    const s = await mergeJob();
    writeFiles(s.jobDir, { "design/chosen.html": "<p>B</p>\n", "design/chosen.md": PICKED });
    writeFileSync(join(s.home, "outside.png"), PNG);
    symlinkSync(join(s.home, "outside.png"), join(s.jobDir, "design/chosen.png"));
    const c = s.ctx();
    assert.equal(await main(["merge", "001-export", ...(json ? ["--json"] : [])], c), 0);
    assert.throws(() => lstatSync(join(s.repo, KEPT, "chosen.png")));
    assert.equal(existsSync(join(s.repo, KEPT, "chosen.html")), true);
    assert.equal(existsSync(join(s.repo, KEPT, "chosen.md")), true);
    assert.equal(commitFiles(s.repo).includes(`${KEPT}/chosen.png`), false);
    if (json) {
      assert.deepEqual(lastJson(c).design, ["chosen.html", "chosen.md"]);
      assert.ok(lastJson(c).warnings.includes(warning.slice("warning: ".length)));
    } else assert.ok(c.output.join("\n").split("\n").includes(warning), c.output.join("\n"));
  }
});

test("028 AC6 merge never copies a hard-linked chosen.md and warns", async () => {
  const s = await mergeJob();
  writeFiles(s.jobDir, { "design/chosen.html": "<p>B</p>\n" });
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  writeFileSync(join(out, "secret.md"), "Picked: B secret\n");
  linkSync(join(out, "secret.md"), join(s.jobDir, "design/chosen.md"));
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0, c.errors.join("\n"));
  assert.throws(() => lstatSync(join(s.repo, KEPT, "chosen.md")));
  assert.equal(commitFiles(s.repo).includes(`${KEPT}/chosen.md`), false);
  assert.deepEqual(lastJson(c).design, ["chosen.html"]);
  assert.ok(lastJson(c).warnings.includes(
    "JOB/design/chosen.md is not a plain file (a symlink, hard link, folder or FIFO): not kept in factory/history/001-export/design/"),
  JSON.stringify(lastJson(c).warnings));
});
