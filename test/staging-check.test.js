// The check of the staging branch: its program, what it writes on the board, and what a red one means for the jobs (src/staging-check.js, src/commit-check.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { ownId } from "../src/process-id.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { CONFIG, patchJob } from "./helpers/job-setup.js";
import { IGNORED, mergingJob, patchBoard, run, sent, shaOf, stagingJob, started } from "./helpers/staging-setup.js";

const ID = "001-export", TWO = { core: { paths: ["src/**"], test: "test ! -e src/bad" }, ui: { paths: ["ui/**"], test: "test ! -e ui/bad" } };
/** @param {any} s */
const staging = (s) => s.board().staging;
/** @param {any} s */
const want = (s) => patchBoard(s, (b) => { b.staging = { ...b.staging, wanted: { why: "a test", n: 1 }, asked: 1 }; });
/** @param {any} s @param {number} n */
const result = (s, n) => JSON.parse(readFileSync(join(s.repo, `factory/staging/check-${n}.json`), "utf8"));
const START = /^staging-\S+: factory staging run$/;

test("without staging the commands say so", async () => {
  const s = await stagingJob({ config: { mainBranch: "main", releaseBranch: undefined } });
  for (const args of [["staging"], ["staging", "check"], ["staging", "run"], ["job", "new", "x", "--repair"]]) {
    const r = await run(s, ...args);
    assert.equal(r.code, 2);
    assert.match(r.data.error, /factory staging on/);
  }
});

test("staging check starts the program once; the program checks exactly the commit, everything of it, and leaves REPO alone", async () => {
  const s = await stagingJob({ config: { components: { core: { paths: ["src/**"], test: "cat src/types.ts && touch made" }, ui: { paths: ["ui/**"], test: "true" } } }, files: { ...IGNORED, ".gitignore": "made\n" } });
  const asked = await run(s, "staging", "check");
  assert.equal(asked.code, 0, asked.data.error);
  assert.equal(started(asked.c).filter((t) => START.test(t)).length, 1);
  writeFileSync(join(s.repo, "src/types.ts"), "an edit of the human\n");
  const r = await run(s, "staging", "run"), sha = shaOf(s);
  assert.deepEqual(r.data.ran, [{ sha, check: "check-1", ok: true, red: [] }]);
  const res = result(s, 1);
  assert.deepEqual([res.full, res.head, res.clean, res.steps.map((/** @type {any} */ st) => `${st.component} ${st.code}`)], [true, sha, true, ["core 0", "ui 0"]]);
  assert.match(readFileSync(res.log, "utf8"), /^a$/m, "the commit's file, not the human's edit");
  assert.deepEqual([existsSync(join(s.repo, "made")), git(s.repo, "status", "--porcelain")], [false, "M src/types.ts"]);
  assert.deepEqual([staging(s).green.sha, staging(s).wanted, staging(s).running], [sha, null, null]);
  assert.deepEqual(sent(r.c), [], "nobody waited for it");
  const again = await run(s, "staging", "check");
  assert.deepEqual([again.data.started, started(again.c).length], [false, 0]);
  assert.match((await run(s, "staging")).data.green.check, /check-1/);
});

test("its worktree cannot push and is the same one next time, at the new commit", async () => {
  const s = await stagingJob();
  git(s.repo, "remote", "add", "origin", s.home);
  want(s);
  await run(s, "staging", "run");
  const wt = join(s.wt, readdirSync(s.wt).find((f) => f.startsWith("factory-staging-")) ?? "");
  assert.notEqual(git(wt, "remote", "get-url", "--push", "origin"), s.home);
  writeFiles(wt, { "left.txt": "x", "src/types.ts": "broken" });
  commit(s.repo, { "src/types.ts": "new\n" });
  want(s);
  await run(s, "staging", "run");
  assert.deepEqual([git(wt, "rev-parse", "HEAD"), readFileSync(join(wt, "src/types.ts"), "utf8"), existsSync(join(wt, "left.txt"))], [shaOf(s), "new\n", false]);
});

test("nothing in factory/staging makes a commit green: every step runs, also for a second check of a red commit", async () => {
  const s = await stagingJob({ config: { components: TWO }, files: { ...IGNORED, "src/bad": "x" } });
  want(s);
  await run(s, "staging", "run");
  const red = result(s, 1);
  assert.equal(red.ok, false);
  const good = { ...red, n: 9, ok: true, steps: red.steps.map((/** @type {any} */ st) => ({ ...st, code: 0 })) };
  writeFileSync(join(s.repo, "factory/staging/check-9.json"), JSON.stringify(good));
  writeFileSync(join(s.repo, "factory/staging/partial-check-10.json"), JSON.stringify({ ...good, left: [], partial: true }));
  const r0 = await run(s, "staging", "check");
  assert.equal(r0.data.started, true);
  const r = await run(s, "staging", "run");
  assert.deepEqual([r.data.ran.length, r.data.ran[0].ok, r.data.ran[0].red], [1, false, ["core test"]]);
  assert.ok(result(s, Number(r.data.ran[0].check.slice(6))).steps.every((/** @type {any} */ st) => !st.reused));
  assert.equal(staging(s).red.check, r.data.ran[0].check);
});

test("a linked factory/staging is refused: the check could not run, the manager hears it once, and only a word starts it again", async () => {
  const s = await stagingJob();
  mkdirSync(join(s.home, "elsewhere"));
  symlinkSync(join(s.home, "elsewhere"), join(s.repo, "factory/staging"));
  want(s);
  const r = await run(s, "staging", "run");
  assert.equal(r.code, 1);
  assert.match(sent(r.c).join(), /the check of staging could not run: .*factory\/staging.*factory staging check starts it again/);
  assert.deepEqual([readdirSync(join(s.home, "elsewhere")), staging(s).running, staging(s).wanted.why], [[], null, "a test"]);
  const claim = async () => { const c = s.ctx(); await main(["manager", "claim"], c); return started(c).filter((t) => START.test(t)).length; };
  assert.equal(await claim(), 0);
  assert.equal(started((await run(s, "staging", "check")).c).length, 1);
  patchBoard(s, (b) => { b.staging.failed = null; });
  assert.equal(await claim(), 1, "a due check comes back when the manager starts");
});

test("one program at a time; one that died is taken over", async () => {
  const s = await stagingJob();
  want(s);
  patchBoard(s, (b) => { b.staging.running = { id: ownId(), sha: null, since: "2026-12-10T12:00:00Z" }; });
  assert.deepEqual((await run(s, "staging", "run")).data, { already: true });
  assert.equal(started((await run(s, "staging", "check")).c).length, 0);
  patchBoard(s, (b) => { b.staging.running.id = { ...b.staging.running.id, pid: 999999999 }; });
  const r = await run(s, "staging", "run");
  assert.equal(r.data.ran.length, 1);
  assert.equal(staging(s).running, null);
});

test("a commit with older commands than today's is checked with its own", async () => {
  const s = await stagingJob();
  // An uncommitted change of REPO's project.json: for a job's check that is a newer main.
  const file = join(s.repo, "factory/project.json"), cfg = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...cfg, components: { core: { paths: ["src/**"], test: "false" } } }));
  want(s);
  const r = await run(s, "staging", "run");
  assert.deepEqual([r.data.ran[0].ok, result(s, 1).steps.length], [true, 2]);
});

test("the last merge before the limit makes a check due and closes the queue; green gives the next lead its turn", async () => {
  const s = await mergingJob(undefined, { staging: { every: 2 } });
  await main(["job", "new", "second"], s.ctx());
  patchBoard(s, (b) => {
    Object.assign(b.jobs[1], { stage: "merge-queue", lead: "lead-002-second" });
    b.mergeQueue = [ID, "002-second"];
    b.staging = { merges: [{ job: "000-old", sha: shaOf(s) }] };
  });
  await run(s, "check", ID, "--merge");
  const m = await run(s, "merge", ID, "--keep");
  assert.equal(m.code, 0, m.data.error);
  assert.deepEqual([m.data.merging, m.data.staging.due], [null, "2 merges since the last green check"]);
  assert.equal(started(m.c).filter((t) => START.test(t)).length, 1);
  assert.deepEqual([s.board().jobs[1].stage, staging(s).merges.map((/** @type {any} */ x) => x.job)], ["merge-queue", ["000-old", ID]]);
  const r = await run(s, "staging", "run");
  assert.equal(r.data.ran.length, 1);
  assert.deepEqual([s.board().jobs[1].stage, staging(s).merges], ["merging", []]);
  assert.match(sent(r.c).join("\n"), /rebase onto staging/);
  assert.match(sent(r.c).join("\n"), /staging is green at .*; 002-second merges next/);
});

test("a merging job goes back to the front when the queue has closed meanwhile, and a refused merge starts the due check", async () => {
  const s = await mergingJob(undefined, { staging: { every: 1 } });
  await main(["job", "new", "second"], s.ctx());
  patchBoard(s, (b) => { b.jobs[1].stage = "merge-queue"; b.mergeQueue = ["002-second"]; b.staging = { merges: [{ job: "000-old", sha: shaOf(s) }] }; });
  const m = await run(s, "merge", ID, "--keep");
  assert.deepEqual([m.code, m.data.closed], [3, "limit"]);
  assert.match(m.data.error, /^001-export waits in the merge queue: 1 merge since the last green check of staging/);
  assert.deepEqual([s.board().jobs[0].stage, s.board().mergeQueue], ["merge-queue", [ID, "002-second"]]);
  assert.equal(started(m.c).filter((t) => START.test(t)).length, 1);
});

/** staging is red in core and ui, by a file each. Job 001 is at the merge's turn. @param {Record<string, string>} fixes what its branch changes @param {object} [config] */
async function redStaging(fixes, config = {}) {
  const s = await mergingJob({ "src/types.ts": "b\n" }, { components: TWO, ...config }, { "src/bad": "x", "ui/bad": "x" });
  want(s);
  const r = await run(s, "staging", "run");
  for (const [f] of Object.entries(fixes)) git(s.jobWt, "rm", "-q", f);
  if (Object.keys(fixes).length) git(s.jobWt, "commit", "-qm", "fix");
  return { s, r };
}

test("red: one message with the steps and the merges that touch them, the merging job steps back, and no check starts by itself", async () => {
  const s = await mergingJob(undefined, { components: TWO, staging: { every: 1 } });
  commit(s.repo, { "ui/bad": "x" });
  const ui = shaOf(s);
  commit(s.repo, { "src/types.ts": "c\n" });
  patchBoard(s, (b) => { b.staging = { merges: [{ job: "000-ui", sha: ui }, { job: "000-core", sha: shaOf(s) }] }; });
  const r = await run(s, "staging", "run"), texts = sent(r.c).filter((t) => /is red at/.test(t));
  assert.equal(texts.length, 1);
  assert.match(texts[0], /staging is red at .*: ui test\. Log: .*factory\/staging\/check-1\.log\. Merges since the last green check that touch it: 000-ui\. Only a repair merges now: factory job new --repair/);
  assert.match(sent(r.c).join("\n"), /only a repair merges now: wait/);
  assert.deepEqual([r.data.ran.length, s.board().jobs[0].stage], [1, "merge-queue"]);
  const m = await run(s, "merge", ID, "--keep");
  assert.deepEqual([m.code, m.data.closed, started(m.c).length], [3, "red", 0]);
  const c = s.ctx();
  await main(["staging"], c);
  assert.match(c.output.join("\n"), /staging is red at .* \(check-1\): ui test – only a repair merges/);
});

test("a job that is red where staging is red says so", async () => {
  const { s } = await redStaging({});
  const c = s.ctx();
  assert.equal(await main(["check", ID], c), 1);
  assert.match(c.output.join("\n"), /^ {2}staging is red in core test since [0-9a-f]{7}: probably not this job$/m);
});

test("a repair: made by the manager only, starts when all slots are taken, one at a time", async () => {
  const { s } = await redStaging({}, { maxParallel: 1 });
  const other = s.ctx({ env: { HC_TERMINAL_ID: "t9" } });
  assert.equal(await main(["job", "new", "--repair", "mend it", "--json"], other), 3);
  for (const text of ["mend it", "mend more"]) assert.equal((await run(s, "job", "new", "--repair", text)).code, 0);
  assert.equal((await run(s, "job", "start", "002-mend-it")).code, 0);
  const second = await run(s, "job", "start", "003-mend-more");
  assert.deepEqual([second.code, /no free slot/.test(second.data.error)], [3, true]);
  assert.equal((await run(s, "job", "new", "--repair", "--review", "src", "x")).code, 2);
});

test("a repair that mends everything merges past the others and makes staging green without another check", async () => {
  const { s } = await redStaging({ "src/bad": "", "ui/bad": "" });
  await main(["job", "new", "second"], s.ctx());
  patchBoard(s, (b) => {
    Object.assign(b.jobs[0], { repair: true, stage: "merge-queue" });
    Object.assign(b.jobs[1], { stage: "merging", lead: "lead-002-second" });
    b.mergeQueue = [ID];
  });
  const other = await run(s, "job", "rebase", ID);
  assert.match(other.data.check ?? JSON.stringify(other.data), /./);
  await run(s, "check", ID, "--full");
  const m = await run(s, "merge", ID, "--keep");
  assert.equal(m.code, 0, m.data.error);
  assert.deepEqual([staging(s).red, staging(s).green.check, staging(s).merges, m.data.staging.due], [null, `${ID}/check-1`, [], null]);
  assert.equal(started(m.c).filter((t) => START.test(t)).length, 0);
});

test("of two faults a repair may mend one: it merges, and the other one stays red", async () => {
  const { s } = await redStaging({ "src/bad": "" });
  await run(s, "check", ID, "--full");
  patchBoard(s, (b) => { b.mergeQueue = [ID]; b.jobs[0].stage = "merging"; });
  assert.equal((await run(s, "merge", ID, "--keep")).data.closed, "red", "a job that is no repair waits");
  patchBoard(s, (b) => { b.jobs[0].repair = true; });
  const m = await run(s, "merge", ID, "--keep");
  assert.equal(m.code, 0, m.data.error);
  assert.deepEqual([staging(s).red.sha, staging(s).red.steps.map((/** @type {any} */ st) => st.component), staging(s).green], [m.data.sha, ["ui"], null]);
});

test("a repair that mends nothing, or breaks something else, does not merge", async () => {
  const { s } = await redStaging({});
  patchJob(s, (j) => { j.repair = true; j.stage = "merging"; });
  await run(s, "check", ID, "--full");
  const nothing = await run(s, "merge", ID, "--keep");
  assert.match(nothing.data.error, /no green check before the merge at .*: the lead runs factory check 001-export --merge/);
  git(s.jobWt, "rm", "-q", "src/bad");
  commit(s.jobWt, { "src/new": "x" });
  patchBoard(s, (b) => { b.staging.red.steps = b.staging.red.steps.filter((/** @type {any} */ st) => st.component === "core"); });
  await run(s, "check", ID, "--full");
  assert.equal((await run(s, "merge", ID, "--keep")).code, 3, "ui is not red on staging by the board");
});

test("the temp folder, the processes and the times of its checks belong to it", async () => {
  const { partsOf } = await import("../src/leftovers.js");
  assert.deepEqual(partsOf("/r/factory/staging/check-3"), { repo: "/r", job: "staging", name: "check-3" });
  assert.deepEqual(partsOf("/r/factory/release/1.2.0/check-1"), { repo: "/r", job: "release-1.2.0", name: "check-1" });
  assert.equal(partsOf("/r/factory/other/check-1"), null);
  const s = await stagingJob();
  want(s);
  await run(s, "staging", "run");
  const { results } = await import("../src/step-times.js");
  const seen = [];
  for await (const { path } of results(s.repo)) seen.push(path);
  assert.deepEqual(seen, [join(s.repo, "factory/staging/check-1.json")]);
});

/** @param {string} [mark] */
const CAP = (mark = "x") => ({ "factory/capabilities/cap-x.md": "# X\n\nStatus: approved\n\n## Features\n### Export\nLine: a\n", "factory/backlog.md": `# Backlog\n- [${mark}] Export – a (cap: cap-x) → 001-export\n` });

test("a capability is done with the green check of a commit that holds its last feature, in a commit of its own", async () => {
  const s = await mergingJob(undefined, {}, CAP());
  patchJob(s, (j) => { j.capability = "cap-x"; });
  await run(s, "check", ID, "--merge");
  const m = await run(s, "merge", ID, "--keep"), doc = () => git(s.repo, "show", "HEAD:factory/capabilities/cap-x.md");
  assert.equal(m.code, 0, m.data.error);
  assert.deepEqual([m.data.capabilityDone, m.data.capabilityBuilt, m.data.staging.due], [null, "cap-x", "capability cap-x is built"]);
  assert.match(doc(), /Status: approved/);
  const c = s.ctx();
  await main(["status"], c);
  assert.match(c.output.join("\n"), /capability cap-x: built, waits for the check of staging/);
  // What the human has staged or edited stays theirs.
  writeFiles(s.repo, { "mine.txt": "x", "factory/capabilities/cap-x.md": `${doc()}\nan edit\n` });
  git(s.repo, "add", "mine.txt");
  const r = await run(s, "staging", "run");
  assert.match(sent(r.c).join(), /staging is green at .*; capability cap-x done/);
  assert.match(doc(), /Status: done/);
  assert.equal(git(s.repo, "show", "--name-only", "--format=%s", "HEAD"), "factory: capability cap-x done\n\nfactory/capabilities/cap-x.md");
  assert.deepEqual([git(s.repo, "diff", "--cached", "--name-only"), /Status: done[\s\S]*an edit/.test(readFileSync(join(s.repo, "factory/capabilities/cap-x.md"), "utf8"))], ["mine.txt", true]);
  assert.equal(r.data.ran.length, 1, "its own commit needs no check");
});

test("a job that waits for its merge is not behind after that commit", async () => {
  const s = await mergingJob(undefined, {}, CAP());
  await run(s, "check", ID, "--merge");
  commit(s.repo, { "factory/capabilities/cap-x.md": "# X\n\nStatus: done\n" });
  const m = await run(s, "merge", ID, "--keep");
  assert.equal(m.code, 0, m.data.error);
});
