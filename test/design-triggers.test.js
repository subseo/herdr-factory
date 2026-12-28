// Design triggers (job 023): the backlog's design tag, the capability's Design: line, factory next and the doctor hint.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { parseBacklog, resolveBacklog, withTags } from "../src/backlog.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { git, makeRepo, writeFiles } from "./helpers/git-repo.js";
import { hcRunOutput } from "./helpers/fixtures.js";
import { lastJson, setManager } from "./helpers/job-setup.js";

const NOTHING = { merged: () => false, capDone: () => false };
/** @param {string} line */
const one = (line) => parseBacklog(`# Backlog\n\n${line}\n`)[0];

// AC1

test("AC1 parseBacklog reads (design) alone", () => {
  const l = one("- [ ] Clocks – nicer clocks (design)");
  assert.equal(l.design, true);
  assert.equal(l.cap, null);
  assert.deepEqual(l.after, []);
  assert.equal(l.title, "Clocks");
  assert.equal(l.feature, "Clocks – nicer clocks");
  assert.equal(l.badTag, null);
});

test("AC1 parseBacklog reads design as the last key after cap and after", () => {
  const forms = /** @type {[string, string|null, string[]][]} */ ([
    ["(cap: cap-ui, design)", "cap-ui", []],
    ["(after: Login, design)", null, ["Login"]],
    ["(cap: cap-ui, after: A & B, design)", "cap-ui", ["A", "B"]],
  ]);
  for (const [bracket, cap, after] of forms) {
    const l = one(`- [ ] Clocks – nicer clocks ${bracket}`);
    assert.deepEqual([l.design, l.cap, l.after, l.feature, l.badTag], [true, cap, after, "Clocks – nicer clocks", null], bracket);
  }
  const plain = one("- [ ] Clocks – nicer clocks (cap: cap-ui, after: A)");
  assert.deepEqual([plain.design, plain.cap, plain.after, plain.feature], [false, "cap-ui", ["A"], "Clocks – nicer clocks"]);
  const none = one("- [ ] Clocks – nicer clocks");
  assert.deepEqual([none.design, none.cap, none.after, none.feature], [false, null, [], "Clocks – nicer clocks"]);
  const taken = one("- [x] Clocks – nicer clocks (design) → 001-clocks");
  assert.deepEqual([taken.design, taken.jobId, taken.feature], [true, "001-clocks", "Clocks – nicer clocks"]);
});

test("AC1 resolveBacklog: a design bracket in another form is an error and the line is in no list", () => {
  for (const bracket of ["(design: yes)", "(Design)", "(design, cap: cap-ui)", "(cap: cap-ui,design)", "(cap: cap-ui, Design)"]) {
    const lines = parseBacklog(`# Backlog\n\n- [ ] Clocks – nicer clocks ${bracket}\n- [ ] Other – x\n`);
    const r = resolveBacklog(lines, NOTHING);
    assert.deepEqual(r.errors, [`line 3: tag bracket not understood: ${bracket}`], bracket);
    assert.deepEqual(r.ready.map((l) => l.title), ["Other"], bracket);
    assert.deepEqual([r.waiting, r.blocked], [[], []], bracket);
  }
});

test("AC1 a bracket that only starts with the word design stays text", () => {
  const l = one("- [ ] Docs – explain (design system work)");
  assert.deepEqual([l.design, l.badTag, l.feature, l.title], [false, null, "Docs – explain (design system work)", "Docs"]);
  assert.deepEqual(resolveBacklog([l], NOTHING).errors, []);
});

test("AC1 withTags writes design as the last part, and parsing gives it back", () => {
  const cases = /** @type {[Parameters<typeof withTags>[1], string][]} */ ([
    [{ cap: "cap-ui", after: ["A"], design: true }, "T – x (cap: cap-ui, after: A, design)"],
    [{ design: true }, "T – x (design)"],
    [{ cap: "cap-ui" }, "T – x (cap: cap-ui)"],
    [{ after: ["A", "B"], design: true }, "T – x (after: A & B, design)"],
    [{ cap: "cap-ui", design: false }, "T – x (cap: cap-ui)"],
  ]);
  for (const [tags, text] of cases) {
    assert.equal(withTags("T – x", tags), text);
    const l = one(`- [ ] ${text}`);
    assert.deepEqual([l.cap, l.after, l.design, l.feature], [tags.cap ?? null, tags.after ?? [], tags.design === true, "T – x"], text);
  }
});

// AC2

/** @param {string} backlog */
async function nextRepo(backlog) {
  const config = { version: 1, maxParallel: 2, components: { app: { paths: ["**"], test: "true" } } };
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify(config), "factory/backlog.md": backlog });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  /** @param {string[]} args */
  const run = async (...args) => {
    const c = fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" },
      responses: { hc: { run: (a) => ({ code: 0, stdout: hcRunOutput(a[a.indexOf("--name") + 1]), stderr: "" }),
        ls: { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" } } } });
    const code = await main([...args, "--json"], c);
    return { code, data: lastJson(c) };
  };
  const boardPath = join(repo, "factory/board.json");
  const board = () => JSON.parse(readFileSync(boardPath, "utf8"));
  const backlogText = () => readFileSync(join(repo, "factory/backlog.md"), "utf8");
  return { repo, run, board, boardPath, backlogText };
}

test("AC2 next makes a design job from a (design) line", async () => {
  const s = await nextRepo("# Backlog\n\n- [ ] Clocks – nicer clocks (design)\n");
  const r = await s.run("next");
  assert.equal(r.code, 0, JSON.stringify(r.data));
  const job = s.board().jobs[0];
  assert.deepEqual([job.id, job.design, job.feature], ["001-clocks", true, "Clocks – nicer clocks"]);
  assert.equal(s.backlogText(), "# Backlog\n\n- [x] Clocks – nicer clocks (design) → 001-clocks\n");
});

test("AC2 next keeps the capability and the design of a (cap: …, design) line", async () => {
  const s = await nextRepo("# Backlog\n\n- [ ] Clocks – nicer clocks (cap: cap-ui, design)\n");
  assert.equal((await s.run("next")).code, 0);
  const job = s.board().jobs[0];
  assert.deepEqual([job.capability, job.design], ["cap-ui", true]);
});

test("AC2 next on an untagged line makes a job without a design key", async () => {
  const s = await nextRepo("# Backlog\n\n- [ ] Clocks – nicer clocks\n");
  assert.equal((await s.run("next")).code, 0);
  assert.equal("design" in s.board().jobs[0], false);
});

test("AC2 next stops on (Design) with exit 3 and starts nothing", async () => {
  const backlog = "# Backlog\n\n- [ ] Clocks – nicer clocks (Design)\n";
  const s = await nextRepo(backlog);
  const r = await s.run("next");
  assert.equal(r.code, 3);
  assert.match(r.data.error, /line 3: tag bracket not understood: \(Design\)/);
  assert.deepEqual((await s.run("status")).data.jobs, []);
  assert.equal(s.backlogText(), backlog);
});

// AC3

const CAP_BACKLOG = "# Backlog\n\n- [ ] Export – CSV\n";
/** @param {Record<string, string>} design value of the Design: line per feature title (none: no line) */
const capDoc = (design = { Face: "yes", Hands: "yes" }) => `# Clock\n\nStatus: proposed\nOrigin: /factory capability\n\n## Goal\ng\n\n## Features\n`
  + `### Face\nLine: a face\n${design.Face ? `Design: ${design.Face}\n` : ""}\n`
  + `### Hands\nAfter: Face\n${design.Hands ? `Design: ${design.Hands}\n` : ""}Line: two hands\n\n`
  + `### Ticks (last)\nLine: tick marks\nAfter: Hands\n${design.Ticks ? `Design: ${design.Ticks}\n` : ""}\n## Out of scope\n`;

const capRepo = (backlog = CAP_BACKLOG) => nextRepo(backlog);

test("AC3 capability add writes the design key for Design: yes", async () => {
  const s = await capRepo();
  writeFiles(s.repo, { "factory/capabilities/cap-x.md": capDoc() });
  const r = await s.run("capability", "add", "cap-x");
  assert.equal(r.code, 0, JSON.stringify(r.data));
  assert.equal(s.backlogText(), `${CAP_BACKLOG}- [~] Face – a face (cap: cap-x, design)\n- [~] Hands – two hands (cap: cap-x, after: Face, design)\n`
    + "- [~] Ticks – tick marks (cap: cap-x, after: Hands)\n");
});

test("AC3 Design: no writes no design key", async () => {
  const s = await capRepo();
  writeFiles(s.repo, { "factory/capabilities/cap-x.md": capDoc({ Face: "no", Hands: "", Ticks: "no" }) });
  assert.equal((await s.run("capability", "add", "cap-x")).code, 0);
  assert.equal(s.backlogText(), `${CAP_BACKLOG}- [~] Face – a face (cap: cap-x)\n- [~] Hands – two hands (cap: cap-x, after: Face)\n`
    + "- [~] Ticks – tick marks (cap: cap-x, after: Hands)\n");
});

test("AC3 a Design: value other than yes or no stops capability add with the other problems", async () => {
  const s = await capRepo();
  writeFiles(s.repo, { "factory/capabilities/cap-x.md": capDoc({ Face: "Yes", Hands: "maybe" }).replace("### Ticks (last)\nLine: tick marks\n", "### Ticks (last)\n") });
  const r = await s.run("capability", "add", "cap-x");
  assert.equal(r.code, 3);
  assert.match(r.data.error, /^cap-x cannot be added:\n/);
  assert.deepEqual(r.data.problems, [
    'feature "Face": Design: must be yes or no, not "Yes"',
    'feature "Hands": Design: must be yes or no, not "maybe"',
    'feature "Ticks": no "Line: <one sentence>" under its heading',
  ]);
  assert.equal(s.backlogText(), CAP_BACKLOG);
});

test("AC3 a started feature's Design: line is not checked", async () => {
  const backlog = `${CAP_BACKLOG}- [x] Face – a face (cap: cap-x) → 001-face\n`;
  const s = await capRepo(backlog);
  writeFiles(s.repo, { "factory/capabilities/cap-x.md": capDoc({ Face: "Yes", Hands: "yes" }) });
  const r = await s.run("capability", "add", "cap-x");
  assert.equal(r.code, 0, JSON.stringify(r.data));
  assert.equal(s.backlogText(), `${backlog}- [~] Hands – two hands (cap: cap-x, after: Face, design)\n- [~] Ticks – tick marks (cap: cap-x, after: Hands)\n`);
});

test("AC3 approve and next make a design job of the first feature", async () => {
  const s = await capRepo("# Backlog\n");
  writeFiles(s.repo, { "factory/capabilities/cap-x.md": capDoc() });
  git(s.repo, "add", "-A");
  git(s.repo, "commit", "-q", "-m", "doc");
  assert.equal((await s.run("capability", "add", "cap-x")).code, 0);
  setManager(s.repo);
  const approved = await s.run("capability", "approve", "cap-x");
  assert.equal(approved.code, 0, JSON.stringify(approved.data));
  const r = await s.run("next");
  assert.equal(r.code, 0, JSON.stringify(r.data));
  const job = s.board().jobs[0];
  assert.match(job.id, /^\d{3}-face$/);
  assert.deepEqual([job.capability, job.design], ["cap-x", true]);
});

// AC4

const DESIGN_HINT = "hint: this repo has a UI but factory/project.json has no design.render: set it, or a design job cannot render its artboards";

/** A repo after factory init, committed and trusted, with project.json changed by `change`. @param {(p: any) => void} change */
async function doctorRepo(change) {
  const repo = await makeRepo("my repo", { "package.json": JSON.stringify({ scripts: { test: "x" } }), "pnpm-lock.yaml": "" });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  await main(["init", "--no-mod"], fakeCtx({ cwd: repo, home }));
  const path = join(repo, "factory/project.json");
  const project = JSON.parse(readFileSync(path, "utf8"));
  change(project);
  writeFileSync(path, JSON.stringify(project, null, 2));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "factory");
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }));
  const c = fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" } });
  const code = await main(["doctor", "--json"], c);
  const data = lastJson(c);
  return { code, data, failing: data.checks.filter((/** @type {any} */ x) => !x.ok).map((/** @type {any} */ x) => x.name) };
}

/** No UI at all: no ui reviewer, no screenshots, no e2e command. @param {any} p */
const noUi = (p) => {
  delete p.reviewers?.ui;
  p.screenshots = null;
  for (const c of Object.values(p.components ?? {})) /** @type {any} */ (c).e2e = null;
  delete p.design;
};

test("AC4 doctor hints at a missing design.render for a ui reviewer; the checks still pass", async () => {
  const r = await doctorRepo((p) => { noUi(p); p.reviewers = { ...p.reviewers, ui: { paths: ["ui/**"] } }; });
  assert.ok(r.data.hints.includes(DESIGN_HINT), JSON.stringify(r.data.hints));
  assert.deepEqual(r.failing, []);
  assert.equal(r.code, 0);
  assert.equal(r.data.checks.some((/** @type {any} */ x) => /design/.test(x.name)), false);
});

test("AC4 the same hint for screenshots alone and for an e2e command alone", async () => {
  const shots = await doctorRepo((p) => { noUi(p); p.screenshots = "ui/test-results/**/*.png"; });
  assert.ok(shots.data.hints.includes(DESIGN_HINT));
  assert.equal(shots.code, 0);
  const e2e = await doctorRepo((p) => { noUi(p); Object.values(p.components)[0].e2e = "pnpm e2e"; });
  assert.ok(e2e.data.hints.includes(DESIGN_HINT));
  assert.equal(e2e.code, 0);
});

test("AC4 no design hint with design.render set, without a UI, or with an invalid project.json", async () => {
  const set = await doctorRepo((p) => { noUi(p); p.reviewers = { ...p.reviewers, ui: { paths: ["ui/**"] } }; p.design = { render: "node r.mjs {html} {png}" }; });
  assert.equal(set.data.hints.includes(DESIGN_HINT), false);
  const plain = await doctorRepo(noUi);
  assert.equal(plain.data.hints.includes(DESIGN_HINT), false);
  assert.equal(plain.code, 0);
  const broken = await doctorRepo((p) => { noUi(p); p.screenshots = "ui/**/*.png"; p.components = 5; });
  assert.deepEqual(broken.failing, ["project.json"]);
  assert.equal(broken.data.hints.includes(DESIGN_HINT), false);
});
