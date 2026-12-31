import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkOutputs, greenSteps, lastFullCheck, partialFile, reserveLog } from "../src/check-partial.js";
import { reusableSteps } from "../src/check-reuse.js";
import { codeStamp } from "../src/code-state.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { commit, git, makeRepo, writeFiles } from "./helpers/git-repo.js";

/** A JOB folder with these files; a value that is no string is written as JSON. @param {Record<string, unknown>} files */
function jobDir(files) {
  const dir = mkdtempSync(join(tmpdir(), "fx-job-"));
  writeFiles(dir, Object.fromEntries(Object.entries(files).map(([name, v]) => [name, typeof v === "string" ? v : JSON.stringify(v)])));
  return dir;
}
/** @param {string} command @param {object} [more] */
const step = (command, more = {}) => ({ component: "core", kind: "test", command, code: 0, seconds: 1, ...more });

test("partialFile: for the job and for a task", () => {
  assert.equal(partialFile("/job", "check-", 3), "/job/partial-check-3.json");
  assert.equal(partialFile("/job", "check-t1-a-", 12), "/job/partial-check-t1-a-12.json");
});

test("reserveLog: the next free number, its log, and the run's name", async () => {
  const dir = jobDir({ "test-1.json": {}, "test-t1-7.json": {}, "test-2.log": "" });
  assert.deepEqual(await reserveLog(dir, "test-"), { n: 3, log: join(dir, "test-3.log"), run: join(dir, "test-3") });
});

test("greenSteps: final and partial files, each step with the code it ran on: its own, or that of its result", async () => {
  const dir = jobDir({
    "check-t1-a-1.json": { dir: "/t1", treeId: "T1", componentKeys: { core: "k1" }, shots: "/shots", steps: [step("a"), step("red", { code: 1 }), step("b", { reused: "check-9" })] },
    "check-1.json": { dir: "/wt", treeId: "T0", componentKeys: { core: "k0" }, shots: null, steps: [step("own", { treeId: "T", componentKeys: { core: "k" } }), step("old")] },
    "check-3.json": { dir: "/wt", clean: false, steps: [step("a foreign file")] },
    "partial-check-2.json": { dir: "/wt", left: [], steps: [step("c", { treeId: "T2", componentKeys: { core: "k2" }, shots: null, flaky: { code: 1 } }),
      step("d", { treeId: "T3", componentKeys: { core: "k3" }, shots: "/shots" }), step("limit", { treeId: "T3", code: 124, timedOut: true })] },
    "check-1.log": "log", "live-1.json": { steps: [step("live")] }, "partial-check-2.json.ab12.tmp": { steps: [step("tmp", { treeId: "T" })] },
  });
  assert.deepEqual((await greenSteps(dir)).map(({ step: s, ...from }) => [s.command, from]), [
    ["own", { name: "check-1", dir: "/wt", treeId: "T", componentKeys: { core: "k" }, shots: null }],
    ["old", { name: "check-1", dir: "/wt", treeId: "T0", componentKeys: { core: "k0" }, shots: null }],
    ["a", { name: "check-t1-a-1", dir: "/t1", treeId: "T1", componentKeys: { core: "k1" }, shots: "/shots" }],
    ["b", { name: "check-9", dir: "/t1", treeId: "T1", componentKeys: { core: "k1" }, shots: "/shots" }],
    ["c", { name: "partial-check-2", dir: "/wt", treeId: "T2", componentKeys: { core: "k2" }, shots: null }],
    ["d", { name: "partial-check-2", dir: "/wt", treeId: "T3", componentKeys: { core: "k3" }, shots: "/shots" }],
  ]);
  assert.deepEqual(await greenSteps(join(dir, "missing")), []);
});

test("greenSteps: a step without a treeId counts by the keys it has, one without both for nothing", async () => {
  const half = { treeId: null, componentKeys: { core: "k" } };
  const dir = jobDir({ "partial-check-1.json": { dir: "/wt", steps: [step("kept", half), step("no key", { treeId: null, componentKeys: {} }), step("odd keys", { treeId: null, componentKeys: ["k"] }),
    step("no field", { componentKeys: { core: "k" } }), step("a number", { ...half, treeId: 5 })] } });
  assert.deepEqual((await greenSteps(dir)).map(({ step: s, treeId, componentKeys }) => [s.command, { treeId, componentKeys }]), [["kept", half]]);
});

test("greenSteps: a link, a file that is not JSON and a partial step without its code give nothing (Review Focus 3)", async () => {
  const good = { dir: "/wt", steps: [step("x", { treeId: "T", componentKeys: {} })] };
  const dir = jobDir({ "elsewhere.txt": good, "partial-check-2.json": "not json",
    "partial-check-3.json": { dir: "/wt", steps: [step("no treeId"), step("a number", { treeId: 5 })] },
    "check-5.json": { dir: "/wt", treeId: "T", steps: [step("a number", { treeId: 5 }), step("the code changed while it ran", { treeId: null })] } });
  symlinkSync(join(dir, "elsewhere.txt"), join(dir, "partial-check-1.json"));
  symlinkSync(join(dir, "elsewhere.txt"), join(dir, "check-1.json"));
  // A FIFO would block the read for good.
  execFileSync("mkfifo", [join(dir, "partial-check-4.json")]);
  assert.deepEqual(await greenSteps(dir), []);
});

test("greenSteps: content of the wrong shape gives nothing and never throws", async () => {
  const dir = jobDir({ "check-1.json": "null", "check-2.json": "[]", "check-3.json": { steps: "abc" }, "check-4.json": { steps: { length: 1 } }, "check-5.json": "7",
    "partial-check-1.json": "null", "partial-check-2.json": { steps: [null, 0, "x", [], { code: 0 }, { code: "0", treeId: "T" }] } });
  assert.deepEqual(await greenSteps(dir), []);
  const odd = jobDir({ "check-1.json": { dir: 1, treeId: "T", componentKeys: "abc", shots: 5, steps: [step("a", { reused: 7 })] } });
  assert.deepEqual((await greenSteps(odd)).map(({ step: _, ...from }) => from), [{ name: "check-1", dir: null, treeId: "T", componentKeys: {}, shots: null }]);
});

test("checkOutputs: the files checks, live runs and ended checks left in a worktree", async () => {
  const dir = jobDir({ "check-1.json": { dir: "/wt", left: ["a.txt", 5] }, "partial-check-2.json": { dir: "/wt", left: ["b.txt"], steps: [] },
    "partial-check-t1-a-1.json": { dir: "/t1", left: ["c.txt"] }, "live-1.json": { dir: "/wt", left: ["d.txt"] },
    "partial-check-3.json": "null", "partial-check-4.json": { dir: "/wt", left: "e.txt" }, "partial-x.json": { dir: "/wt", left: ["f.txt"] }, "real.txt": { dir: "/wt", left: ["g.txt"] } });
  symlinkSync(join(dir, "real.txt"), join(dir, "partial-check-5.json"));
  assert.deepEqual([...await checkOutputs(dir, "/wt")].sort(), ["a.txt", "b.txt", "d.txt"]);
  assert.deepEqual([...await checkOutputs(dir)].sort(), ["a.txt", "b.txt", "c.txt", "d.txt"]);
});

test("lastFullCheck: the newest full one of this prefix, never a partial file or a link", async () => {
  const dir = jobDir({ "check-2.json": { full: true, ok: true, head: "h2" }, "check-10.json": { full: false, ok: true }, "check-11.json": "null",
    "check-t1-a-12.json": { full: true, ok: true }, "partial-check-13.json": { full: true, ok: true }, "real.txt": { full: true, ok: true } });
  symlinkSync(join(dir, "real.txt"), join(dir, "check-14.json"));
  assert.deepEqual(await lastFullCheck(dir, "check-"), { full: true, ok: true, head: "h2", n: 2 });
  assert.equal(await lastFullCheck(dir, "check-t2-b-"), null);
});

test("codeStamp: HEAD and the changed tracked files, not the untracked ones", async () => {
  const repo = await makeRepo("my repo", { "a.txt": "a\n", "b.txt": "b\n" });
  const c = fakeCtx({ cwd: repo });
  const clean = await codeStamp(c, repo);
  assert.match(clean.head, /^[0-9a-f]{40}$/);
  assert.match(clean.changes, /^[0-9a-f]{64}$/);
  assert.equal(c.calls.length, 2, "it runs before every step");
  writeFiles(repo, { "new.txt": "n\n" });
  assert.deepEqual(await codeStamp(c, repo), clean);
  writeFiles(repo, { "a.txt": "a2\n" });
  const edited = await codeStamp(c, repo);
  assert.deepEqual([edited.head === clean.head, edited.changes === clean.changes], [true, false]);
  writeFiles(repo, { "a.txt": "a3\n" });
  assert.notEqual((await codeStamp(c, repo)).changes, edited.changes);
  writeFiles(repo, { "a.txt": "a\n" });
  assert.deepEqual(await codeStamp(c, repo), clean);
  commit(repo, { "a.txt": "a4\n" });
  const moved = await codeStamp(c, repo);
  assert.deepEqual([moved.head === clean.head, moved.changes === clean.changes], [false, true]);
});

test("codeStamp: the user's diff settings do not count, also when their output is never the same", async () => {
  const repo = await makeRepo("my repo", { "a.txt": "a\n", ".gitattributes": "*.txt diff=own\n" });
  const program = join(mkdtempSync(join(tmpdir(), "fx-diff-")), "own");
  writeFiles(join(program, ".."), { own: "#!/bin/sh\necho $$\n" });
  chmodSync(program, 0o755);
  writeFiles(repo, { "a.txt": "a2\n" });
  const c = fakeCtx({ cwd: repo });
  const plain = await codeStamp(c, repo);
  for (const key of ["diff.own.textconv", "diff.external"]) {
    git(repo, "config", key, program);
    assert.deepEqual(await codeStamp(c, repo), plain, key);
  }
});

test("pick AC9 a step that ran only some tests counts for the same choice of the same task, for nothing else", async () => {
  const code = { treeId: "tree", componentKeys: { core: "k" } }, plain = { component: "core", kind: /** @type {const} */ ("e2e"), command: "a" };
  const cut = { ...plain, picked: { specs: 1, of: 9, why: "1 changed file" }, cut: { task: "t1", key: "x" } };
  /** Is a green `ran` reused for `now`? @param {object} ran @param {any} now @param {object} [check] */
  const reused = async (ran, now, check = {}) => (await reusableSteps(jobDir({ "check-t1-1.json": { dir: "/w", ...code, steps: [{ ...ran, code: 0 }] } }),
    { steps: [now], full: false, dir: "/w", treeId: "tree", keys: { core: "k" }, task: "t1", ...check }))(now);
  assert.equal((await reused(cut, cut))?.cut, true);
  assert.equal((await reused(plain, cut))?.cut, false, "a whole run has them all");
  for (const [now, check] of /** @type {[any, object][]} */ ([[{ ...cut, cut: { task: "t1", key: "y" } }, {}], [{ ...cut, cut: { task: "t2", key: "x" } }, { task: "t2" }], [cut, { task: "t2" }],
    [plain, {}], [plain, { task: undefined }], [plain, { full: true, keys: {}, task: undefined }], [plain, { treeId: "other", task: undefined }]]))
    assert.equal(await reused(cut, now, check), undefined, JSON.stringify([now, check]));
  // Whatever is left of the marks: it is no whole run.
  for (const mark of [{ picked: cut.picked }, { leftOut: [{ test: "a", since: "t1" }] }, { cut: cut.cut }, { cut: "x" }]) assert.equal(await reused({ ...plain, ...mark }, plain), undefined, JSON.stringify(mark));
});
