// Fixes of the final whole-branch review of the capabilities feature.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { parseBacklog, resolveBacklog } from "../src/backlog.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { makeRepo, writeFiles } from "./helpers/git-repo.js";
import { lastJson, startedJob } from "./helpers/job-setup.js";

const none = { merged: () => false, capDone: () => false };

test("resolve: a trailing bracket that looks like tags but is not the exact form is an error", () => {
  for (const [line, bracket] of [["B – b (After: A)", "(After: A)"], ["B – b (after:A)", "(after:A)"], ["B – b(after: A)", "(after: A)"],
    ["B – b (cap : x)", "(cap : x)"], ["B – b (cap: cap-x, after:A)", "(cap: cap-x, after:A)"]]) {
    const r = resolveBacklog(parseBacklog(`- [ ] A – a\n- [ ] ${line}\n`), none);
    assert.deepEqual(r.errors, [`line 2: tag bracket not understood: ${bracket}`], line);
    assert.deepEqual(r.ready.map((l) => l.title), ["A"], line);
  }
  const ok = resolveBacklog(parseBacklog("- [ ] A – a\n- [ ] B – b (after: A)\n- [ ] C – c (see after: the fix)\n"), none);
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.ready.map((l) => l.title), ["A", "C"]);
  assert.deepEqual(ok.waiting.map((w) => [w.line.title, w.on]), [["B", "A"]]);
  // a bracket on a line that is not open, or one that is no tag, is no error
  assert.deepEqual(resolveBacklog(parseBacklog("- [x] A – a (After: Z) → 001-a\n- [ ] B – b (note)\n"), none).errors, []);
});

test("next exits 3 and starts nothing for a mistyped tag bracket", async () => {
  const s = await startedJob({ files: { "factory/backlog.md": "# Backlog\n\n- [x] export → 001-export\n- [ ] B – b (After: A)\n" } });
  const c = s.ctx();
  assert.equal(await main(["next"], c), 3);
  assert.match(c.errors.join(""), /line 4: tag bracket not understood: \(After: A\)/);
  assert.equal(s.board().jobs.length, 1);
});

test("job start refuses a split job like a merged one", async () => {
  const s = await startedJob();
  const b = s.board(); b.jobs[0].stage = "split";
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  const c = s.ctx();
  assert.equal(await main(["job", "start", "001-export"], c), 2);
  assert.match(c.errors.join(""), /001-export is split/);
});

test("status text line shows the document status and running jobs; a computed-done capability is not listed", async () => {
  const s = await startedJob();
  const cap = (/** @type {string} */ backlog) => writeFiles(s.repo, {
    "factory/capabilities/cap-x.md": "# X\n\nStatus: approved\n\n## Features\n", "factory/backlog.md": backlog, "factory/history/000-a/spec.md": "s\n" });
  cap("- [x] A – a (cap: cap-x) → 000-a\n- [x] B – b (cap: cap-x) → 001-export\n- [~] C – c (cap: cap-x)\n");
  const t = s.ctx();
  await main(["status"], t);
  assert.match(t.output.join("\n"), /^cap-x  approved  1\/3 merged, 1 running  \(waits for the human check\)$/m);
  cap("- [x] A – a (cap: cap-x) → 000-a\n");
  const c = s.ctx();
  await main(["status", "--json"], c);
  assert.deepEqual(lastJson(c).capabilities, []);
});

/** @param {string} backlog */
async function setup(backlog) {
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify({ version: 1, components: {} }), "factory/backlog.md": backlog });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  /** @param {string[]} args */
  const run = async (...args) => { const c = fakeCtx({ cwd: repo, home }); const code = await main([...args, "--json"], c); return { code, data: lastJson(c), c }; };
  return { repo, run, backlogText: () => readFileSync(join(repo, "factory/backlog.md"), "utf8"), doc: (/** @type {string} */ id) => readFileSync(join(repo, `factory/capabilities/${id}.md`), "utf8") };
}
const TWO = "# X\n\nStatus: approved\n\n## Features\n### A\nLine: a\n### B (last)\nLine: b\nAfter: A\n";

test("rework that only removes open lines keeps Status; computed done writes Status done", async () => {
  const { repo, run, doc, backlogText } = await setup(
    "- [x] A – a (cap: cap-x) → 004-a\n- [x] B – b (cap: cap-x, after: A) → 005-b\n- [ ] C – c (cap: cap-x, after: B)\n\n## Triage\n");
  writeFiles(repo, { "factory/capabilities/cap-x.md": TWO, "factory/history/004-a/spec.md": "s" });
  assert.equal((await run("capability", "add", "cap-x")).code, 0);
  assert.doesNotMatch(backlogText(), /C – c/);
  assert.match(doc("cap-x"), /^Status: approved$/m); // 005-b is not merged yet
  writeFiles(repo, { "factory/history/005-b/spec.md": "s" });
  assert.equal((await run("capability", "add", "cap-x")).code, 0);
  assert.match(doc("cap-x"), /^Status: done$/m);
});

test("split refuses a job that is a feature of a capability", async () => {
  const s = await startedJob({ files: { "factory/backlog.md": "# Backlog\n\n- [x] export → 001-export\n" } });
  const b = s.board(); b.jobs[0].capability = "cap-a";
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  const c = s.ctx();
  assert.equal(await main(["split", "001-export"], c), 3);
  assert.match(c.errors.join(""), /001-export is a feature of cap-a: features are never split/);
  assert.equal(s.board().jobs[0].stage, "plan");
});

test("split: when cleanup fails the output says why", async () => {
  const s = await startedJob({ files: { "factory/backlog.md": "# Backlog\n\n- [x] export → 001-export\n" } });
  const failing = { responses: { hc: { ls: { code: 1, stdout: "", stderr: "boom-ls" } } } };
  const c = s.ctx(failing);
  assert.equal(await main(["split", "001-export", "--json"], c), 0);
  const d = lastJson(c);
  assert.equal(d.cleanup, null);
  assert.match(d.cleanupError, /boom-ls/);
  const s2 = await startedJob({ files: { "factory/backlog.md": "# Backlog\n\n- [x] export → 001-export\n" } });
  const t = s2.ctx(failing);
  assert.equal(await main(["split", "001-export"], t), 0);
  assert.match(t.output.join("\n"), /cleanup failed: .*boom-ls.*; run factory cleanup --all/);
});

test("the manager's orphan rule leaves out jobs that wait for the human (the command leaves out split ones); the docs name the tag rule", () => {
  const read = (/** @type {string} */ f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8").replace(/\s+/g, " ");
  assert.ok(read("templates/claude/skills/factory/SKILL.md").includes("`factory status --for resume --json` (paused, or no live lead), without `needs-human`"));
  assert.ok(read("docs/manual.md").includes("tag bracket not understood"));
  assert.ok(read("templates/factory/README.md").includes("tag bracket not understood"));
});
