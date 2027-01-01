// What a review found in the staging branch's checks: a clean-up beside them, a branch the human rewrote, a program killed between two steps, and who hears what.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { settleCaps } from "../src/cap-done.js";
import { ownId } from "../src/process-id.js";
import { keepRed, noteRed } from "../src/staging.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { patchJob } from "./helpers/job-setup.js";
import { IGNORED, mergingJob, patchBoard, run, sent, shaOf, stagingJob } from "./helpers/staging-setup.js";

const ID = "001-export", AT = "2026-12-10T12:00:00Z";
const TWO = { core: { paths: ["src/**"], test: "test ! -s src/bad" }, ui: { paths: ["ui/**"], test: "test ! -s ui/bad" } };
const staging = (/** @type {any} */ s) => ({ merges: [], green: null, red: null, wanted: null, failed: null, ...s.board().staging });
const want = (/** @type {any} */ s) => patchBoard(s, (b) => { b.staging = { ...b.staging, wanted: { why: "x", n: 1 }, asked: 1 }; });

test("a clean-up while a check of staging runs leaves its temp folder alone, also between two steps", async () => {
  const s = await stagingJob({ config: { components: { core: { paths: ["src/**"], gate: ["true", 'mktemp "$TMPDIR/x.XXXX"'], test: "true" } } } });
  want(s);
  const c = s.ctx(), { sh } = c;
  let swept = false;
  c.sh = async (command, opts) => {
    if (/mktemp/.test(command) && !swept) { swept = true; assert.equal(await main(["cleanup", "--old", "--json"], s.ctx()), 0); }
    return sh(command, opts);
  };
  await main(["staging", "run"], c);
  assert.deepEqual([swept, staging(s).red, staging(s).green?.sha], [true, null, shaOf(s)]);
});

test("the human takes a red commit back: a check makes staging green again, and a check that began before says nothing of the branch", async () => {
  const s = await stagingJob({ config: { components: TWO } }), good = shaOf(s);
  want(s);
  await run(s, "staging", "run");
  commit(s.repo, { "src/bad": "x" });
  patchBoard(s, (b) => { b.staging.merges = [{ job: "000-bad", sha: shaOf(s) }]; });
  want(s);
  await run(s, "staging", "run");
  assert.ok(staging(s).red);
  git(s.repo, "reset", "-q", "--hard", good);
  assert.equal((await run(s, "staging", "check")).code, 0);
  await run(s, "staging", "run");
  assert.deepEqual([staging(s).red, staging(s).green.sha, staging(s).merges, staging(s).wanted], [null, good, [], null]);
});

test("merges and a green commit that are in no branch any more go with the next green check, and no check repeats without end", async () => {
  const s = await stagingJob({ config: { components: TWO, staging: { every: 1 } } }), good = shaOf(s);
  commit(s.repo, { "src/types.ts": "b\n" });
  const gone = shaOf(s);
  git(s.repo, "reset", "-q", "--hard", good);
  patchBoard(s, (b) => { b.staging = { green: { sha: gone, at: AT, check: "check-9" }, merges: [{ job: "000-x", sha: gone }] }; });
  const r = await run(s, "staging", "run");
  assert.deepEqual([r.data.ran.length, staging(s).green.sha, staging(s).merges], [1, good, []]);
});

test("killed after the green check and before what follows: the next claim gives the waiting job its turn", async () => {
  const s = await mergingJob();
  patchBoard(s, (b) => { b.jobs[0].stage = "merge-queue"; b.staging = { green: { sha: shaOf(s), at: AT, check: "check-1" } }; });
  const c = s.ctx();
  await main(["manager", "claim"], c);
  assert.equal(s.board().jobs[0].stage, "merging");
  assert.match(sent(c).join("\n"), /rebase onto staging/);
});

test("its worktree is never somebody else's folder: a link to REPO, a folder without git and another repo's stay as they are", async () => {
  const s = await stagingJob();
  want(s);
  await run(s, "staging", "run");
  const wt = join(s.wt, readdirSync(s.wt).find((f) => f.startsWith("factory-staging-")) ?? "");
  git(s.repo, "worktree", "remove", "--force", wt);
  writeFileSync(join(s.repo, "src/types.ts"), "an edit\n");
  writeFileSync(join(s.repo, "mine.txt"), "x");
  for (const make of [() => symlinkSync(s.repo, wt), () => { mkdirSync(wt); writeFileSync(join(wt, "theirs"), "x"); }]) {
    make();
    patchBoard(s, (b) => { b.staging = { wanted: { why: "x", n: 1 }, asked: 1 }; });
    const r = await run(s, "staging", "run");
    assert.match(r.data.failed, /is no worktree of this repo: look at it, move it away, then run factory staging check/);
    assert.deepEqual([git(s.repo, "branch", "--show-current"), readFileSync(join(s.repo, "src/types.ts"), "utf8"), existsSync(join(s.repo, "mine.txt"))], ["staging", "an edit\n", true]);
    if (!existsSync(join(wt, "theirs"))) unlinkSync(wt);
  }
  assert.ok(existsSync(join(wt, "theirs")));
});

test("a job that is red only where staging was hears when it is green again; the others do not", async () => {
  const s = await stagingJob({ config: { components: TWO } }), sha = shaOf(s);
  commit(s.jobWt, { "src/bad": "x" });
  await run(s, "check", ID);
  const step = (/** @type {string} */ component) => ({ component, kind: "test", command: `test ! -s ${component === "core" ? "src" : "ui"}/bad` });
  for (const [component, heard] of /** @type {const} */ ([["ui", false], ["core", true]])) {
    patchJob(s, (j) => { j.stage = "integrate"; });
    patchBoard(s, (b) => { b.staging = { red: { sha, at: AT, check: "check-1", steps: [step(component)] }, wanted: { why: "x", n: 1 }, asked: 1 }; });
    const r = await run(s, "staging", "run");
    assert.equal(staging(s).red, null);
    assert.equal(sent(r.c).some((t) => /staging is green again: factory job rebase 001-export, then its check again/.test(t)), heard, component);
  }
});

test("a repair's check says what it still has to mend, or that it is enough", async () => {
  const s = await stagingJob({ config: { components: TWO } });
  const step = (/** @type {string} */ c, /** @type {string} */ dir) => ({ component: c, kind: "test", command: `test ! -s ${dir}/bad` });
  patchBoard(s, (b) => { b.jobs[0].repair = true; b.staging = { red: { sha: shaOf(s), at: AT, check: "check-1", steps: [step("core", "src"), step("ui", "ui")] } }; });
  commit(s.jobWt, { "src/bad": "x", "ui/bad": "x" });
  const text = async () => { const c = s.ctx(); await main(["check", ID, "--full"], c); return c.output.join("\n"); };
  assert.match(await text(), /staging is red in core test, ui test: this repair has to mend it/);
  commit(s.jobWt, { "src/bad": "" });
  assert.match(await text(), /mended a step of staging and leaves ui test red, as staging is: this check is enough/);
});

test("a result that says full and names no steps is no check before a merge into staging", async () => {
  const s = await mergingJob();
  writeFileSync(join(s.jobDir, "check-9.json"), JSON.stringify({ n: 9, full: true, ok: true, clean: true, head: git(s.jobWt, "rev-parse", "HEAD"), steps: [] }));
  const r = await run(s, "merge", ID, "--keep");
  assert.equal(r.code, 3);
  assert.match(r.data.error, /check-9 does not cover repo gate/);
});

test("--merge in a worktree with uncommitted changes names itself again, not the check of everything", async () => {
  const s = await mergingJob();
  writeFileSync(join(s.jobWt, "src/types.ts"), "not committed\n");
  const c = s.ctx();
  await main(["check", ID, "--merge"], c);
  assert.match(c.output.join("\n"), /then run factory check 001-export --merge again/);
});

test("a red check that ends a release says so, also when staging itself is green by then", async () => {
  const s = await stagingJob({ config: { components: TWO }, files: { ...IGNORED, "src/bad": "x" } }), sha = shaOf(s);
  patchBoard(s, (b) => { b.release = { version: "1.0.0", try: 1, sha, base: sha, github: "me/app", state: "check", at: AT, running: ownId() }; });
  want(s);
  const c = s.ctx(), { sh } = c;
  c.sh = async (...a) => { const r = await sh(...a); patchBoard(s, (b) => { b.staging.green = { sha, at: AT, check: "release 1.0.0" }; }); return r; };
  await main(["staging", "run"], c);
  assert.deepEqual([staging(s).red, s.board().release.state], [null, "stopped"]);
  assert.match(sent(c).join("\n"), /release 1\.0\.0 \([0-9a-f]{7}\) was stopped: staging is red at its commit/);
});

test("a check is the manager's to start", async () => {
  const s = await stagingJob();
  assert.equal(await main(["staging", "check", "--json"], s.ctx({ env: { HC_TERMINAL_ID: "t9" } })), 3);
});

test("who waits for a step that was red hears of the green check, also when the red had changed meanwhile, and for a task's check too", async () => {
  const s = await stagingJob({ config: { components: TWO } }), sha = shaOf(s), at = AT;
  commit(s.jobWt, { "src/bad": "x" });
  const step = (/** @type {string} */ c, /** @type {string} */ dir) => ({ component: c, kind: "test", command: `test ! -s ${dir}/bad` }), core = step("core", "src"), ui = step("ui", "ui");
  await run(s, "check", ID);
  patchJob(s, (j) => { j.stage = "build"; });
  patchBoard(s, (b) => { b.staging = { red: { sha, at, check: "check-1", steps: [core, ui] } }; });
  await keepRed(s.repo, staging(s).red, sha, [ui]);
  await noteRed(s.ctx(), s.repo, { sha, at: "2026-12-10T13:00:00Z", check: "check-2", steps: [ui] });
  assert.deepEqual([staging(s).red.at, staging(s).red.steps, staging(s).red.was], [at, [ui], [core, ui]]);
  const red = staging(s).red;
  /** The program's check is green. */
  const green = async () => { patchBoard(s, (b) => { b.staging = { red, wanted: { why: "x", n: 1 }, asked: 1 }; }); return sent((await run(s, "staging", "run")).c).filter((t) => /is green again/.test(t)); };
  assert.equal((await green()).length, 1);
  for (const f of readdirSync(s.jobDir).filter((f) => /^check-1\.(json|log)$/.test(f))) renameSync(join(s.jobDir, f), join(s.jobDir, f.replace("check-", "check-t1-a-")));
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ tasks: { "t1-a": "building" } }) });
  assert.match((await green()).join(), /then its check again \(t1-a: git merge factory\/001-export there first\)/);
});

test("a capability whose last merge brought no code is done by the check that was green before it", async () => {
  const s = await stagingJob({ files: { ...IGNORED, "factory/backlog.md": "# Backlog\n\n- [x] One (cap: cap-a) → 005-one\n", "factory/capabilities/cap-a.md": "# A\n\nStatus: approved\n\n## Features\n\n### One\n" } }), before = shaOf(s);
  commit(s.repo, { "factory/history/005-one/spec.md": "x" });
  patchBoard(s, (b) => { b.staging = { green: { sha: before, at: AT, check: "check-1" } }; });
  const c = s.ctx(), { done } = await settleCaps(c, s.repo, { tell: true });
  assert.deepEqual(done, ["cap-a"]);
  assert.match(sent(c).join(), /capability cap-a done/);
});
