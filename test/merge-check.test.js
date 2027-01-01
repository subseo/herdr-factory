// factory check --merge and what factory merge takes of it, in a project with staging.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { CONFIG, patchJob, startedJob } from "./helpers/job-setup.js";
import { STAGING, mergingJob as changed, run, stagingJob } from "./helpers/staging-setup.js";

const ID = "001-export";
const stepsIn = (/** @type {any} */ s, /** @type {number} */ n) => JSON.parse(readFileSync(join(s.jobDir, `check-${n}.json`), "utf8"));
const names = (/** @type {any} */ r) => r.steps.map((/** @type {any} */ st) => `${st.component ?? "repo"} ${st.kind}`);

test("without staging --merge says what to run, and beside --full or --task it is no command", async () => {
  const off = await startedJob();
  const r = await run(off, "check", ID, "--merge");
  assert.equal(r.code, 2);
  assert.match(r.data.error, /--merge is for a project with a staging branch .*: run factory check 001-export --full$/);
  const on = await stagingJob();
  for (const more of [["--full"], ["--task", "t1-contract"]]) assert.equal((await run(on, "check", ID, "--merge", ...more)).code, 2);
});

test("--merge runs the steps of the touched components and the repo's gate, and the merge takes it", async () => {
  const s = await changed();
  assert.equal((await run(s, "check", ID, "--merge")).code, 0);
  const r = stepsIn(s, 1);
  assert.deepEqual([names(r), r.full, r.merge, r.components], [["repo gate", "core test"], false, true, ["core"]]);
  const m = await run(s, "merge", ID, "--keep");
  assert.equal(m.code, 0, m.data.error);
  assert.equal(git(s.repo, "rev-parse", "main"), git(s.repo, "rev-parse", "HEAD~1^{/init}"), "main stays where it was");
});

test("a file in no component counts for all of them", async () => {
  const s = await changed({ "tools/x.sh": "x\n" });
  await run(s, "check", ID, "--merge");
  assert.deepEqual(names(stepsIn(s, 1)), ["repo gate", "core test", "ui test"]);
});

test("--merge takes over a step of exactly this code, and none that is only green on the same component files", async () => {
  const s = await changed();
  await run(s, "check", ID);
  await run(s, "check", ID, "--merge");
  assert.ok(stepsIn(s, 2).steps.every((/** @type {any} */ st) => st.reused && !st.byKey));
  commit(s.jobWt, { "docs.md": "x\n" });
  await run(s, "check", ID, "--merge");
  assert.ok(stepsIn(s, 3).steps.every((/** @type {any} */ st) => !st.reused), "the tree is another one");
});

test("--merge checks everything when the job changes the checks", async () => {
  const s = await changed({ "src/types.ts": "b\n", "factory/project.json": JSON.stringify({ ...STAGING, gate: ["true # gate", "true # new"] }) });
  const r = await run(s, "check", ID, "--merge");
  assert.match(r.c.errors.join("\n"), /^unknown risk \(the checks: factory\/project\.json\), mode standard: full$/m);
  assert.deepEqual([stepsIn(s, 1).full, names(stepsIn(s, 1))], [true, ["repo gate", "repo gate", "core test", "ui test"]]);
});

test("the merge goes by what the diff needs, not by what the result says of itself", async () => {
  const s = await changed({ "src/types.ts": "b\n", "ui/a.ts": "a\n" });
  await run(s, "check", ID, "--merge");
  const file = join(s.jobDir, "check-1.json"), good = JSON.parse(readFileSync(file, "utf8"));
  const ui = good.steps.findIndex((/** @type {any} */ st) => st.component === "ui");
  /** @type {[(r: any) => void, RegExp][]} */
  const bad = [[(r) => { r.steps.splice(ui, 1); }, /^check-1 does not cover ui test \(medium risk \(core, ui\), mode standard: targeted\): the lead runs factory check 001-export --merge \(rebase sent/],
    [(r) => { r.steps[ui].byKey = true; }, /does not cover ui test/], [(r) => { r.steps[ui].cut = { task: "t1-a", key: "x" }; }, /does not cover ui test/],
    [(r) => { r.steps[ui].code = 1; }, /does not cover ui test/], [(r) => { delete r.merge; }, /^no green check before the merge at .*factory check 001-export --merge/],
    [(r) => { r.ok = false; }, /^no green check before the merge/], [(r) => { r.head = "f".repeat(40); }, /^no green check before the merge/],
    [(r) => { r.clean = false; }, /without uncommitted changes: the lead commits them and runs factory check 001-export --merge/]];
  for (const [change, why] of bad) {
    const r = structuredClone(good);
    change(r);
    writeFileSync(file, JSON.stringify(r));
    const m = await run(s, "merge", ID, "--keep");
    assert.equal(m.code, 3);
    assert.match(m.data.error, why);
  }
  writeFileSync(file, JSON.stringify(good));
  assert.equal((await run(s, "merge", ID, "--keep")).code, 0);
});

test("a job that changes the checks, or repairs, needs the check of everything", async () => {
  const s = await changed();
  await run(s, "check", ID, "--merge");
  patchJob(s, (j) => { j.repair = true; });
  const m = await run(s, "merge", ID, "--keep");
  assert.match(m.data.error, /^check-1 does not cover ui test \(full check, because it repairs the staging branch\): the lead runs factory check 001-export --merge/);
});

test("a merge that was cut off before the board knew it counts as one that left its tests out", async () => {
  const s = await changed();
  await run(s, "check", ID, "--merge");
  const boardText = readFileSync(join(s.repo, "factory/board.json"), "utf8"), hook = join(s.repo, ".git/hooks/post-commit");
  writeFileSync(hook, "#!/bin/sh\necho '{' > factory/board.json\nrm factory/log/board.last.json\n", { mode: 0o755 });
  assert.equal((await run(s, "merge", ID, "--keep")).code, 1);
  rmSync(hook);
  writeFileSync(join(s.repo, "factory/board.json"), boardText);
  const again = await run(s, "merge", ID, "--keep");
  assert.equal(again.code, 0, again.data.error);
  const [m] = s.board().staging.merges;
  assert.deepEqual([m.job, m.level, m.left], [ID, "targeted", [{ component: "core", kind: "test", command: STAGING.components.core.test }]]);
});

test("factory job rebase names the check its merge needs", async () => {
  const s = await changed();
  const text = async () => { const c = s.ctx(); await main(["job", "rebase", ID], c); return c.output.join("\n"); };
  assert.match(await text(), /run factory check 001-export --merge/);
  patchJob(s, (j) => { j.stage = "check"; });
  assert.match(await text(), /run factory check 001-export( |$)(?!--)/);
});

test("the numbers of UI tests: a component the check left out keeps its own", async () => {
  const PLAY = "echo 'Running 4 tests using 1 worker'";
  const s = await changed({ "ui/a.ts": "a\n" }, { components: { ...CONFIG.components, ui: { paths: ["ui/**"], e2e: PLAY }, web: { paths: ["web/**"], e2e: "true" } } });
  writeFiles(s.repo, { "factory/log/ui-tests.json": JSON.stringify({ web: 7, ui: 3, gone: 9 }) });
  await run(s, "check", ID, "--merge");
  const r = stepsIn(s, 1);
  // Only a real Playwright run is counted: the number stands in for one.
  r.steps.find((/** @type {any} */ st) => st.component === "ui").tests = 4;
  writeFileSync(join(s.jobDir, "check-1.json"), JSON.stringify(r));
  const m = await run(s, "merge", ID, "--keep");
  assert.deepEqual(m.data.uiTests, ["ui: 4 UI tests, 1 more than before"]);
  assert.deepEqual(JSON.parse(readFileSync(join(s.repo, "factory/log/ui-tests.json"), "utf8")), { web: 7, ui: 4 });
  assert.ok(existsSync(join(s.repo, "factory/history", ID)));
});
