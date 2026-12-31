// The sweep over a repo's old data: after a merge, with a claim, and as factory cleanup --old.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { commit, writeFiles } from "./helpers/git-repo.js";
import { lastJson, startedJob } from "./helpers/job-setup.js";

const LS = (/** @type {object[]} */ terminals) => ({ hc: { ls: { code: 0, stdout: JSON.stringify({ terminals }), stderr: "" } } });
/** 14 days before the time of the tests, and an hour less. */
const DUE = "2026-11-26T12:00:00.000Z", NOT_YET = "2026-11-26T13:00:00.000Z";

/**
 * A repo whose board has these jobs, each with a temp folder and screenshots.
 * @param {Record<string, object>} jobs id → board fields
 */
async function repoWith(jobs) {
  const s = await startedJob({ files: { "factory/.gitignore": "jobs/\nboard.json\nlog/\n*.lock\n" } });
  const root = join(s.home, ".cache/factory/tmp"), repo = realpathSync(s.repo);
  const temp = (/** @type {string} */ id) => join(root, `mr${id.split("-")[0]}`);
  const dir = (/** @type {string} */ id) => join(s.repo, "factory/jobs", id);
  const set = (/** @type {(b: any) => void} */ fn) => { const b = s.board(); fn(b); writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b)); };
  set((b) => { for (const [id, more] of Object.entries(jobs)) b.jobs.push({ id, feature: id, branch: `factory/${id}`, lead: `lead-mr${id.split("-")[0]}`, space: null, waitingFor: null, ...more }); });
  for (const id of Object.keys(jobs)) {
    writeFiles(temp(id), { "owner.json": JSON.stringify({ repo, job: id }), "job/x": "x" });
    writeFiles(dir(id), { "screenshots/a/1.png": "p", "test-results-check-4/r.txt": "r", "ui-tests-check-4-ui.json": "u", "ui-check-t1-a-2-step1/list.txt": "l", "spec.md": "s", "check-1.log": "l", "design/chosen.png": "d", "log/lead.jsonl": "l" });
  }
  const old = async (/** @type {string[]} */ args = [], /** @type {Record<string, any>} */ over = {}) => {
    const c = s.ctx({ responses: LS([]), ...over });
    const code = await main(["cleanup", "--old", ...args, "--json"], c);
    return { code, r: lastJson(c), c };
  };
  return { ...s, root, temp, dir, set, old, repoPath: repo };
}
const names = (/** @type {any} */ r) => r.cleaned.map((/** @type {any} */ x) => `${x.kind} ${x.name}`).sort();
const shotsLeft = (/** @type {string} */ dir) => ["screenshots", "test-results-check-4", "ui-tests-check-4-ui.json", "ui-check-t1-a-2-step1"].filter((d) => existsSync(join(dir, d))).length;

test("temp folders of merged and split jobs go, screenshots 14 days after the merge; everything else of a job stays", async () => {
  const s = await repoWith({ "002-due": { stage: "merged", mergedAt: DUE }, "003-new": { stage: "merged", mergedAt: NOT_YET }, "004-split": { stage: "split" } });
  const { code, r } = await s.old();
  assert.equal(code, 0);
  assert.deepEqual(names(r), ["screenshots 002-due", "temp mr002", "temp mr003", "temp mr004"]);
  for (const id of ["002-due", "003-new", "004-split"]) {
    assert.ok(!existsSync(s.temp(id)), id);
    assert.equal(shotsLeft(s.dir(id)), id === "002-due" ? 0 : 4, id);
    for (const file of ["spec.md", "check-1.log", "design/chosen.png", "log/lead.jsonl"]) assert.ok(existsSync(join(s.dir(id), file)), `${id} ${file}`);
  }
  assert.deepEqual(names((await s.old()).r), []);
});

test("nothing of a job that is not done goes, also not of its merged tasks or when it is paused", async () => {
  const stages = ["queued", "spec", "build", "review", "needs-human", "merge-queue", "merging", "waiting"];
  const s = await repoWith(Object.fromEntries(stages.map((stage, i) => [`01${i}-x`, { stage, mergedAt: DUE, herdrRun: "old" }])));
  for (const id of stages.map((_, i) => `01${i}-x`)) writeFiles(s.dir(id), { "status/lead.json": JSON.stringify({ stage: "merged", updated: DUE, tasks: { "t1-a": "merged" } }) });
  const { r } = await s.old();
  assert.deepEqual(r, { cleaned: [], kept: [] });
  for (const id of stages.map((_, i) => `01${i}-x`)) assert.ok(existsSync(join(s.temp(id), "job/x")) && shotsLeft(s.dir(id)) === 4, id);
});

test("an older job without mergedAt: the time its lead.json got at the cleanup, else nothing goes", async () => {
  const s = await repoWith({ "002-a": { stage: "merged" }, "003-b": { stage: "merged" }, "004-c": { stage: "merged" }, "005-d": { stage: "merged", mergedAt: "soon" }, "006-e": { stage: "merged" } });
  const lead = (/** @type {string} */ id, /** @type {object|string} */ v) => writeFiles(s.dir(id), { "status/lead.json": typeof v === "string" ? v : JSON.stringify(v) });
  lead("002-a", { stage: "merged", updated: DUE });
  lead("004-c", { stage: "review", updated: DUE });
  lead("006-e", "{ broken");
  assert.deepEqual(names((await s.old()).r).filter((/** @type {string} */ n) => n.startsWith("screen")), ["screenshots 002-a"]);
  for (const id of ["003-b", "004-c", "005-d", "006-e"]) assert.equal(shotsLeft(s.dir(id)), 4, id);
});

test("a folder the board does not vouch for stays: another repo's, a job not on the board, no owner, a link, no board at all", async () => {
  const s = await repoWith({ "002-a": { stage: "merged" }, "003-b": { stage: "merged" }, "004-c": { stage: "merged" }, "005-d": { stage: "merged" }, "006-e": { stage: "merged" } });
  writeFiles(s.temp("002-a"), { "owner.json": JSON.stringify({ repo: "/other", job: "002-a" }) });
  s.set((b) => { b.jobs = b.jobs.filter((/** @type {any} */ j) => j.id !== "003-b"); });
  rmSync(join(s.temp("004-c"), "owner.json"));
  const outside = join(s.home, "outside");
  writeFiles(outside, { "owner.json": JSON.stringify({ repo: s.repoPath, job: "005-d" }), "job/x": "x" });
  rmSync(s.temp("005-d"), { recursive: true });
  symlinkSync(outside, s.temp("005-d"));
  const { r } = await s.old();
  assert.deepEqual(names(r), ["temp mr006"]);
  assert.deepEqual(r.kept.map((/** @type {any} */ k) => k.path), [s.temp("004-c"), s.temp("003-b")]);
  assert.match(r.kept[0].why, /does not say whose it is/);
  assert.match(r.kept[1].why, /003-b is not on the board/);
  for (const path of [s.temp("002-a"), s.temp("003-b"), s.temp("004-c"), outside]) assert.ok(existsSync(join(path, "job/x")), path);

  const none = await repoWith({ "002-a": { stage: "merged", mergedAt: DUE } });
  rmSync(join(none.repo, "factory/board.json"));
  assert.deepEqual((await none.old([], { env: {} })).r.cleaned, []);
  writeFileSync(join(none.repo, "factory/board.json"), "{ broken");
  assert.deepEqual((await none.old([], { env: {} })).r.cleaned, []);
  assert.ok(existsSync(join(none.temp("002-a"), "job/x")));
});

test("a merged job with an open terminal (merge --keep) or a run keeps its folder, and so do all when hc does not answer", async () => {
  const s = await repoWith({ "002-a": { stage: "merged" }, "003-b": { stage: "merged" } });
  const terminal = { address: "t7", name: "lead-mr002", state: "live", status: "idle", cwd: s.repo };
  const processes = [{ pid: 7, run: join(s.repo, "factory/jobs/003-b/live-1"), command: "vite" }];
  const { r } = await s.old([], { responses: LS([terminal]), processes });
  assert.deepEqual(r.cleaned, []);
  assert.match(r.kept[0].why, /lead-mr002 is still open/);
  assert.match(r.kept[1].why, /a run of the factory uses it/);
  const mute = await s.old([], { responses: { hc: { ls: { code: 1, stdout: "", stderr: "no core" } } } });
  assert.deepEqual([mute.code, mute.r.cleaned], [0, []]);
  assert.match(mute.r.kept[0].why, /hc ls failed: no core/);
  assert.ok(existsSync(s.temp("002-a")) && existsSync(s.temp("003-b")));
});

test("screenshots that are a link stay, and so does all of a job whose folder is one", async () => {
  const s = await repoWith({ "002-a": { stage: "merged", mergedAt: DUE }, "003-b": { stage: "merged", mergedAt: DUE } });
  const outside = join(s.home, "outside");
  writeFiles(outside, { "screenshots/precious.png": "x" });
  rmSync(join(s.dir("002-a"), "screenshots"), { recursive: true });
  symlinkSync(join(outside, "screenshots"), join(s.dir("002-a"), "screenshots"));
  rmSync(s.dir("003-b"), { recursive: true });
  symlinkSync(outside, s.dir("003-b"));
  const { r } = await s.old();
  assert.ok(existsSync(join(outside, "screenshots/precious.png")));
  assert.ok(existsSync(join(s.dir("002-a"), "screenshots")) && !existsSync(join(s.dir("002-a"), "test-results-check-4")));
  assert.equal(r.kept.length, 2);
});

test("--dry-run lists the same with sizes and changes nothing", async () => {
  const s = await repoWith({ "002-due": { stage: "merged", mergedAt: DUE } });
  const dry = await s.old(["--dry-run"]);
  assert.equal(dry.code, 0);
  assert.ok(existsSync(join(s.temp("002-due"), "job/x")) && shotsLeft(s.dir("002-due")) === 4);
  assert.deepEqual(dry.r.cleaned.map((/** @type {any} */ x) => typeof x.kb), ["number", "number"]);
  const c = s.ctx({ responses: LS([]) });
  assert.equal(await main(["cleanup", "--old", "--dry-run"], c), 0);
  assert.match(c.output.join("\n"), /^would clean: up to 1 MB \(temp folder mr002, screenshots of 002-due\)$/m);
  assert.ok(c.output.join("\n").includes(s.temp("002-due")), "each folder by its path");
  assert.deepEqual(names((await s.old()).r), names(dry.r));
  const again = s.ctx({ responses: LS([]) });
  assert.equal(await main(["cleanup", "--old"], again), 0);
  assert.match(again.output.join("\n"), /nothing to clean/);
});

test("--old is the manager's and takes no job; --dry-run belongs to it", async () => {
  const s = await repoWith({ "002-due": { stage: "merged", mergedAt: DUE } });
  assert.equal((await s.old([], { env: { HC_TERMINAL_ID: "t99" } })).code, 3);
  assert.ok(existsSync(s.temp("002-due")));
  assert.equal((await s.old(["002-due"])).code, 2);
  assert.equal((await s.old(["--all"])).code, 2);
  assert.equal(await main(["cleanup", "002-due", "--dry-run"], s.ctx()), 2);
  assert.ok(existsSync(s.temp("002-due")));
});

/** Makes 001-export ready to merge. @param {Awaited<ReturnType<typeof repoWith>>} s */
async function readyToMerge(s) {
  commit(s.jobWt, { "src/types.ts": "b\n" });
  await main(["check", "001-export", "--full"], s.ctx());
  writeFiles(s.jobDir, { "spec.md": "spec", "decision.md": "APPROVE" });
  s.set((b) => { b.jobs[0].stage = "merge-queue"; b.mergeQueue = ["001-export"]; });
}

test("a merge notes its time, deletes the job's folder and sweeps the others", async () => {
  const s = await repoWith({ "002-due": { stage: "merged", mergedAt: DUE } });
  await readyToMerge(s);
  assert.ok(existsSync(s.temp("001-export")));
  const c = s.ctx({ responses: LS([]) });
  assert.equal(await main(["merge", "001-export"], c), 0);
  assert.equal(s.board().jobs[0].mergedAt, "2026-12-10T12:00:00.000Z");
  assert.ok(!existsSync(s.temp("001-export")) && !existsSync(s.temp("002-due")) && shotsLeft(s.dir("002-due")) === 0);
  assert.deepEqual(c.output.join("\n").match(/^cleaned: .*$/gm)?.map((l) => l.replace(/^.*?\(/, "(")), ["(temp folders mr001, mr002, screenshots of 002-due)"]);
});

test("merge --keep keeps the job's folder while its agents run", async () => {
  const s = await repoWith({});
  await readyToMerge(s);
  const c = s.ctx({ responses: LS([{ address: "t7", name: "lead-mr001", state: "live", status: "idle", cwd: s.jobWt }]) });
  assert.equal(await main(["merge", "001-export", "--keep", "--json"], c), 0);
  assert.ok(existsSync(s.temp("001-export")));
  assert.ok(!c.output.join("\n").includes("still open"), "only cleanup --old names what stays");
});

test("claim sweeps too, and a sweep that fails is a warning", async () => {
  const s = await repoWith({ "002-due": { stage: "merged", mergedAt: DUE } });
  const c = s.ctx({ responses: LS([]) });
  assert.equal(await main(["manager", "claim"], c), 0);
  assert.ok(!existsSync(s.temp("002-due")));
  assert.match(c.output.join("\n"), /^cleaned: up to 1 MB \(temp folder mr002, screenshots of 002-due\)$/m);
  const quiet = s.ctx({ responses: LS([]) });
  assert.equal(await main(["manager", "claim", "--json"], quiet), 0);
  assert.deepEqual(lastJson(quiet).cleaned, []);

  mkdirSync(s.temp("002-due"), { recursive: true });
  writeFiles(s.temp("002-due"), { "owner.json": JSON.stringify({ repo: s.repoPath, job: "002-due" }) });
  const broken = s.ctx({ responses: LS([]) });
  broken.factoryProcesses = async () => { throw new Error("no /proc"); };
  assert.equal(await main(["manager", "claim", "--json"], broken), 0);
  assert.match(lastJson(broken).warnings.join(), /old data not cleaned: no \/proc/);
  assert.equal(JSON.parse(readFileSync(join(s.repo, "factory/board.json"), "utf8")).managerAddress, "t2y");
});

test("the folder of a running job stays, also when its owner.json names one that is done", async () => {
  const s = await repoWith({ "002-run": { stage: "build" }, "003-done": { stage: "merged" } });
  writeFiles(s.temp("002-run"), { "owner.json": JSON.stringify({ repo: s.repoPath, job: "003-done" }) });
  const { r } = await s.old();
  assert.deepEqual(names(r), ["temp mr003"]);
  assert.ok(existsSync(join(s.temp("002-run"), "job/x")));
  assert.deepEqual(r.kept, [{ path: s.temp("002-run"), why: "its owner.json names 003-done, which has another number" }]);
});

test("a merge names a folder it cannot delete once", async (t) => {
  const s = await repoWith({});
  await readyToMerge(s);
  const locked = join(s.temp("001-export"), "job/locked");
  writeFiles(locked, { x: "x" });
  chmodSync(locked, 0o500);
  t.after(() => chmodSync(locked, 0o700));
  const c = s.ctx({ responses: LS([]) }), { run } = c;
  c.run = async (cmd, args, opts) => cmd === "find" ? { code: 1, stdout: "", stderr: "" } : run(cmd, args, opts);
  assert.equal(await main(["merge", "001-export"], c), 0);
  assert.equal(c.output.join("\n").split("\n").filter((l) => l.includes("cannot be deleted")).length, 1);
});
