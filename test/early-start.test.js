// Early start: a waiting job builds on the branch of the job that is in review (src/based-on.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { greenCheckAt } from "../src/based-on.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { lastJson, sends, startedJob } from "./helpers/job-setup.js";

const CONFIG = { version: 1, components: { core: { paths: ["src/**"], test: "true" }, ui: { paths: ["ui/**"], test: "true" } },
  reviewers: { ux: { paths: ["ui/**"] }, code: { always: true } } };
const FILES = { "factory/.gitignore": "jobs/\nboard.json\nlog/\n*.lock\n", "src/schema.d.ts": "0\n", "src/a.ts": "0\n", "ui/x.css": "0\n" };
const HOT = "- t1-a | core | after: - | src/schema.d.ts";
const [A, B, C] = ["001-export", "002-import", "003-sync"];

/** Jobs 001, 002, … with these plan lines; 002 (the base) is at stage plan and has a commit, 001 waits for it. */
async function jobs(plans = [HOT, HOT]) {
  const s = await startedJob({ config: CONFIG, files: FILES, plan: `## Tasks\n${plans[0]}\n` });
  const names = ["export", "import", "sync"];
  for (let i = 1; i < plans.length; i++) {
    await main(["job", "new", names[i]], s.ctx());
    await main(["job", "start", `00${i + 1}-${names[i]}`], s.ctx());
    writeFiles(s.repo, { [`factory/jobs/00${i + 1}-${names[i]}/plan.md`]: `## Tasks\n${plans[i]}\n` });
  }
  const wt = (/** @type {string} */ id) => join(s.wt, `factory-${id}`);
  const job = (/** @type {string} */ id) => s.board().jobs.find((/** @type {{id: string}} */ j) => j.id === id);
  const set = (/** @type {string} */ id, /** @type {Record<string, any>} */ fields) => {
    const b = s.board();
    Object.assign(b.jobs.find((/** @type {{id: string}} */ j) => j.id === id), fields);
    writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b, null, 2));
  };
  const run = async (/** @type {string[]} */ ...args) => {
    const c = s.ctx();
    const code = await main([...args, "--json"], c);
    const r = lastJson(c);
    return { code, r, c, err: r.error ?? c.errors.join("") };
  };
  const ok = async (/** @type {string[]} */ ...args) => {
    const x = await run(...args);
    assert.equal(x.code, 0, `${args.join(" ")}: ${x.err}`);
    return x;
  };
  const head = (/** @type {string} */ id) => git(wt(id), "rev-parse", "HEAD");
  const has = (/** @type {string} */ id, /** @type {string} */ sha) => {
    try { git(wt(id), "merge-base", "--is-ancestor", sha, "HEAD"); return true; } catch { return false; }
  };
  const dir = (/** @type {string} */ id) => join(s.repo, "factory/jobs", id);
  set(B, { stage: "plan" });
  commit(wt(B), { "src/schema.d.ts": "base\n", "ui/x.css": "base\n" }, "base work");
  return { ...s, wt, job, set, run, ok, head, has, dir };
}
/** 001 waits for 002, whose first review round starts with a green check: 001 builds on it. */
async function early(plans = [HOT, HOT]) {
  const s = await jobs(plans);
  assert.equal((await s.run("go", A, "--self")).code, 3);
  await s.ok("check", B);
  const r = await s.ok("reviewers", B, "1");
  return { ...s, sha: s.head(B), released: r };
}
/** Merges the base 002 as its lead and the manager would. */
async function mergeBase(/** @type {Awaited<ReturnType<typeof jobs>>} */ s) {
  await s.ok("job", "rebase", B);
  await s.run("check", B, "--full");
  writeFiles(s.dir(B), { "spec.md": "spec", "decision.md": "APPROVE", "follow-ups.md": "None.\n" });
  const b = s.board();
  Object.assign(b.jobs[1], { stage: "merge-queue", waitingFor: null });
  b.mergeQueue = [B];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  return s.ok("merge", B);
}
const board = (/** @type {{repo: string}} */ s) => readFileSync(join(s.repo, "factory/board.json"), "utf8");
const OPEN = /^001-export builds on 002-import, which is not merged yet: it goes on after that merge/;
const MERGED = /^002-import is merged: run factory job rebase 001-export first, then factory check 001-export$/;

test("greenCheckAt: the last job check at that commit is green and clean", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-job-"));
  const write = (/** @type {string} */ name, /** @type {object} */ v) => writeFileSync(join(dir, name), JSON.stringify(v));
  assert.equal(await greenCheckAt(dir, "h"), false);
  write("check-t1-a-1.json", { head: "h", ok: true, clean: true });
  assert.equal(await greenCheckAt(dir, "h"), false, "a task check does not count");
  write("check-9.json", { head: "h", ok: true, clean: true });
  assert.equal(await greenCheckAt(dir, "h"), true);
  assert.equal(await greenCheckAt(dir, "other"), false);
  write("check-10.json", { head: "h", ok: false, clean: true });
  assert.equal(await greenCheckAt(dir, "h"), false, "a later red one counts, by number");
  write("check-11.json", { head: "h", ok: true, clean: false });
  assert.equal(await greenCheckAt(dir, "h"), false, "uncommitted changes");
  write("else.json", { head: "h", ok: true, clean: true });
  symlinkSync(join(dir, "else.json"), join(dir, "check-12.json"));
  assert.equal(await greenCheckAt(dir, "h"), false, "a link is no check");
});

test("reviewers sets built to HEAD only with a green check there, also in a later round", async () => {
  const s = await jobs();
  await s.ok("reviewers", B, "1");
  assert.equal(s.job(B).built, undefined);
  await s.ok("check", B);
  await s.ok("reviewers", B, "1");
  const first = s.head(B);
  assert.equal(s.job(B).built, first);
  commit(s.wt(B), { "src/a.ts": "fix\n" });
  await s.ok("reviewers", B, "2");
  assert.equal(s.job(B).built, first, "no check at the new HEAD: the last built commit stays");
  await s.ok("check", B);
  await s.ok("reviewers", B, "2");
  assert.equal(s.job(B).built, s.head(B));
});

test("the review of the base starts the waiting job on its branch", async () => {
  const s = await early();
  assert.deepEqual(s.released.r.released, [A]);
  const j = s.job(A);
  assert.deepEqual([j.stage, j.waitingFor, j.basedOn], ["plan", null, { job: B, sha: s.sha }]);
  assert.ok(s.has(A, s.sha));
  assert.equal(readFileSync(join(s.wt(A), "src/schema.d.ts"), "utf8"), "base\n");
  assert.deepEqual(sends(s.released.c).map((a) => a.slice(1)),
    [["lead-mr001", "go – builds on 002-import, which is in review: its code is in your branch"]]);
});

test("without a green check nobody starts early", async () => {
  const s = await jobs();
  await s.run("go", A, "--self");
  await s.ok("reviewers", B, "1");
  assert.deepEqual([s.job(A).stage, s.job(A).waitingFor, s.job(A).basedOn], ["waiting", B, undefined]);
});

test("a job that comes when the other is in review already starts at once with go --self", async () => {
  const s = await jobs();
  await s.ok("check", B);
  await s.ok("reviewers", B, "1");
  const o = await s.ok("overlap", A);
  assert.deepEqual([o.r.wait, o.r.base], [B, { job: B, sha: s.head(B) }]);
  const r = await s.ok("go", A, "--self");
  assert.deepEqual(r.r, { go: true, wait: null, files: ["src/schema.d.ts"], basedOn: B, message: `go – builds on ${B}, which is in review: its code is in your branch` });
  assert.deepEqual(sends(r.c), []);
  assert.ok(s.has(A, s.head(B)));
  // A resumed lead runs go again: same answer, nothing moves.
  const before = s.head(A);
  assert.equal((await s.ok("go", A, "--self")).r.basedOn, B);
  assert.deepEqual([s.head(A), s.job(A).stage], [before, "plan"]);
});

test("the board has basedOn before git merges, and a failed merge leaves the job waiting", async () => {
  const s = await jobs();
  await s.ok("check", B);
  await s.ok("reviewers", B, "1");
  const c = s.ctx();
  const real = c.run.bind(c);
  /** @type {any} */ let seen = null;
  c.run = async (cmd, args, opts) => {
    if (cmd === "git" && args[0] === "merge" && args.includes(s.head(B))) { seen = s.job(A).basedOn; throw new Error("killed"); }
    return real(cmd, args, opts);
  };
  assert.equal(await main(["go", A, "--self", "--json"], c), 3);
  assert.deepEqual(seen, { job: B, sha: s.head(B) });
  assert.deepEqual([s.job(A).stage, s.job(A).waitingFor, s.job(A).basedOn], ["waiting", B, undefined]);
  assert.match(lastJson(c).warnings.join(), /killed/);
});

test("a conflict with the built branch: the job waits as before, its worktree is untouched", async () => {
  const s = await jobs();
  commit(s.wt(A), { "src/schema.d.ts": "mine\n" });
  const before = s.head(A);
  await s.ok("check", B);
  await s.ok("reviewers", B, "1");
  const r = await s.run("go", A, "--self");
  assert.equal(r.code, 3);
  assert.match(r.r.warnings.join(), /src\/schema\.d\.ts/);
  assert.deepEqual([s.job(A).stage, s.job(A).waitingFor, s.job(A).basedOn], ["waiting", B, undefined]);
  assert.deepEqual([s.head(A), git(s.wt(A), "status", "--porcelain")], [before, ""]);
});

test("two jobs in the way: no early start until one is left", async () => {
  const s = await jobs([`${HOT}\n- t2-b | core | after: - | src/b.d.ts`, HOT, "- t1-a | core | after: - | src/b.d.ts"]);
  s.set(C, { stage: "plan" });
  await s.ok("check", B);
  await s.ok("reviewers", B, "1");
  const o = await s.ok("overlap", A);
  assert.deepEqual([o.r.wait, o.r.base], [C, undefined], "waits for the one that is not built");
  assert.equal((await s.run("go", A, "--self")).code, 3);
  assert.equal(s.job(A).waitingFor, C);
});

test("one level: a job that builds on another blocks a third and releases nobody", async () => {
  const s = await early([`${HOT}\n- t2-b | core | after: - | src/b.d.ts`, HOT, "- t1-a | core | after: - | src/b.d.ts"]);
  assert.equal((await s.run("go", C, "--self")).code, 3);
  assert.equal(s.job(C).waitingFor, A);
  commit(s.wt(A), { "src/b.d.ts": "1\n" });
  await s.ok("check", A);
  assert.equal((await s.run("reviewers", A, "1")).code, 3);
  assert.deepEqual([s.job(A).waitingFor, s.job(A).built], [B, undefined]);
  assert.deepEqual([s.job(C).stage, s.job(C).waitingFor], ["waiting", A]);
  // Also while it waits for its base, with code in its branch, it blocks.
  s.set(C, { stage: "spec", waitingFor: null });
  assert.equal((await s.ok("overlap", C)).r.wait, A);
});

test("the base never waits for the job that builds on it", async () => {
  const s = await early();
  s.set(B, { stage: "spec" });
  assert.equal((await s.ok("overlap", B)).r.wait, null);
});

test("an open base: gate, approve and merge refuse and change nothing; reviewers sets the job waiting", async () => {
  const s = await early();
  commit(s.wt(A), { "src/a.ts": "1\n" });
  await s.ok("check", A);
  const before = board(s);
  for (const cmd of ["gate", "approve"]) {
    const r = await s.run(cmd, A);
    assert.equal(r.code, 3, cmd);
    assert.match(r.err, OPEN, cmd);
    assert.equal(board(s), before, cmd);
  }
  const r = await s.run("reviewers", A, "1");
  assert.equal(r.code, 3);
  assert.match(r.err, OPEN);
  assert.match(r.err, /end your turn$/);
  assert.deepEqual([s.job(A).stage, s.job(A).waitingFor], ["waiting", B]);
  assert.equal(s.job(A).reviewerPicks, undefined);
  assert.equal(existsSync(join(s.dir(A), "round-1")), false);
  const b = s.board();
  b.jobs[0].stage = "merge-queue";
  b.mergeQueue = [A];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  const main0 = git(s.repo, "rev-parse", "main");
  const m = await s.run("merge", A);
  assert.equal(m.code, 3);
  assert.match(m.err, OPEN);
  assert.equal(git(s.repo, "rev-parse", "main"), main0);
});

test("an answer to a spec check stays possible, and go afterwards keeps the base", async () => {
  const s = await early();
  await s.ok("hold", A, "spec", "check");
  await s.ok("approve", A);
  assert.equal(s.job(A).stage, "spec");
  assert.equal((await s.ok("go", A, "--self")).r.basedOn, B);
  assert.deepEqual([s.job(A).stage, s.job(A).basedOn], ["plan", { job: B, sha: s.sha }]);
});

test("an affected check leaves out what only the base changed; --full runs everything", async () => {
  const s = await early();
  commit(s.wt(A), { "src/a.ts": "1\n" });
  assert.deepEqual((await s.ok("check", A)).r.components, ["core"]);
  assert.deepEqual((await s.ok("check", A, "--full")).r.components, ["core", "ui"]);
});

test("split refuses a job another one builds on", async () => {
  const s = await early();
  const before = board(s);
  const r = await s.run("split", B);
  assert.equal(r.code, 3);
  assert.match(r.err, /^001-export builds on 002-import: it cannot be split/);
  assert.equal(board(s), before);
  assert.equal(existsSync(join(s.repo, "factory/capabilities")), false);
});

test("the base merges while the job waits: main is in its branch, it goes on to its review", async () => {
  const s = await early();
  commit(s.wt(A), { "src/a.ts": "1\n" });
  await s.run("reviewers", A, "1");
  commit(s.wt(B), { "ui/x.css": "review fix\n" }, "review fix");
  const fix = s.head(B);
  const m = await mergeBase(s);
  assert.deepEqual(m.r.released, [A]);
  assert.ok(s.has(A, fix));
  assert.deepEqual([s.job(A).stage, s.job(A).waitingFor, s.job(A).basedOn], ["review", null, undefined]);
  assert.deepEqual(sends(m.c).filter((a) => a[1] === "lead-mr001").map((a) => a[2]),
    ["go – 002-import is merged and in your branch: factory check 001-export, then the review"]);
  await s.ok("check", A);
  const r = await s.ok("reviewers", A, "1");
  assert.deepEqual(r.r.picked.map((/** @type {any} */ p) => p.key), ["code"], "only its own files: the base's ui change needs no ux review here");
});

test("the base merges while the job builds: nothing touches its branch, the lead brings main in", async () => {
  const s = await early();
  commit(s.wt(A), { "src/a.ts": "1\n" });
  const before = s.head(A);
  const m = await mergeBase(s);
  assert.deepEqual(sends(m.c).filter((a) => a[1] === "lead-mr001").map((a) => a[2]),
    ["002-import is merged: factory job rebase 001-export before your next factory check"]);
  assert.deepEqual([s.head(A), s.job(A).stage, s.job(A).basedOn?.job], [before, "plan", B]);
  for (const args of [["reviewers", A, "1"], ["gate", A], ["approve", A]]) {
    const r = await s.run(...args);
    assert.equal(r.code, 3, args[0]);
    assert.match(r.err, MERGED, args[0]);
  }
  assert.equal(s.job(A).stage, "plan");
  await s.ok("job", "rebase", A);
  assert.equal(s.job(A).basedOn, undefined);
  await s.ok("check", A);
  await s.ok("reviewers", A, "1");
});

test("a conflict at the merge of the base: the job goes on with a rebase, basedOn stays until it is done", async () => {
  const s = await early();
  commit(s.wt(A), { "src/schema.d.ts": "mine\n" });
  await s.run("reviewers", A, "1");
  commit(s.wt(B), { "src/schema.d.ts": "review fix\n" }, "review fix");
  const m = await mergeBase(s);
  assert.deepEqual(sends(m.c).filter((a) => a[1] === "lead-mr001").map((a) => a[2]),
    ["go – factory job rebase 001-export first: main conflicts with your branch"]);
  assert.deepEqual([s.job(A).stage, s.job(A).waitingFor, s.job(A).basedOn?.job], ["review", null, B]);
  assert.equal((await s.run("job", "rebase", A)).code, 3);
  assert.equal(s.job(A).basedOn?.job, B);
  assert.throws(() => git(s.wt(A), "merge", "main"));
  commit(s.wt(A), { "src/schema.d.ts": "both\n" }, "resolved");
  await s.ok("job", "rebase", A);
  assert.equal(s.job(A).basedOn, undefined);
});

test("job rebase before the base is merged keeps basedOn", async () => {
  const s = await early();
  await s.ok("job", "rebase", A);
  assert.equal(s.job(A).basedOn?.job, B);
});

test("the base is held: the job that builds on it stays blocked, status and the night report say why", async () => {
  const s = await early();
  commit(s.wt(A), { "src/a.ts": "1\n" });
  await s.run("reviewers", A, "1");
  const h = await s.ok("hold", B, "escalate");
  assert.deepEqual(h.r.released, []);
  assert.deepEqual([s.job(A).stage, s.job(A).waitingFor, s.job(A).basedOn?.job], ["waiting", B, B]);
  const c = s.ctx();
  await main(["status"], c);
  assert.match(c.output.join("\n"), /001-export .*builds on 002-import \(waits in the escalate\)/);
  assert.equal((await s.ok("status")).r.jobs.find((/** @type {any} */ j) => j.id === A).basedOn, B);
  await mergeBase(s);
  assert.deepEqual([s.job(A).stage, s.job(A).basedOn], ["review", undefined]);
});

test("a job held while it builds on another gets no surprise merge into its branch", async () => {
  const s = await early();
  await s.ok("hold", A, "manual", "check");
  const before = s.head(A);
  await mergeBase(s);
  assert.deepEqual([s.head(A), s.job(A).stage, s.job(A).basedOn?.job], [before, "needs-human", B]);
  const r = await s.run("approve", A);
  assert.equal(r.code, 3);
  assert.match(r.err, MERGED);
});

test("a small job on another's branch: only its own files count at task merge", async () => {
  const s = await early();
  s.set(A, { size: "S" });
  await s.ok("task", "start", A, "t1-a");
  commit(s.wt(A), { "src/schema.d.ts": "mine\n" });
  assert.deepEqual((await s.ok("task", "merge", A, "t1-a")).r.files, ["src/schema.d.ts"]);
  commit(s.wt(A), { "ui/x.css": "foreign\n" });
  const r = await s.run("task", "merge", A, "t1-a");
  assert.equal(r.code, 3);
  assert.match(r.err, /ui\/x\.css/);
});

test("a red check at HEAD, or a green one at an older commit, starts nobody", async () => {
  const s = await jobs();
  await s.run("go", A, "--self");
  await s.ok("check", B);
  commit(s.wt(B), { "src/a.ts": "later\n" });
  assert.equal((await s.ok("reviewers", B, "1")).r.released, undefined);
  writeFiles(s.dir(B), { "check-9.json": JSON.stringify({ head: s.head(B), ok: false, clean: true }) });
  assert.equal((await s.ok("reviewers", B, "1")).r.released, undefined);
  assert.deepEqual([s.job(A).stage, s.job(B).built], ["waiting", undefined]);
});

test("a job that had a review round already never starts on another's branch: that round would count for foreign code", async () => {
  const s = await jobs();
  await s.ok("check", B);
  await s.ok("reviewers", B, "1");
  s.set(A, { reviewerPicks: { 1: ["code"] } });
  assert.equal((await s.ok("overlap", A)).r.base, undefined);
  assert.equal((await s.run("go", A, "--self")).code, 3);
  assert.deepEqual([s.job(A).waitingFor, s.job(A).basedOn], [B, undefined]);
});

test("two go calls at once: the code in the branch always has its mark on the board", async () => {
  const s = await jobs();
  await s.ok("check", B);
  await s.ok("reviewers", B, "1");
  const hook = join(s.repo, ".git/hooks/pre-merge-commit");
  writeFiles(s.repo, { ".git/hooks/pre-merge-commit": "#!/bin/sh\nsleep 0.4\n" });
  chmodSync(hook, 0o755);
  await Promise.all([s.run("go", A, "--self"), s.run("go", A, "--self")]);
  assert.ok(s.has(A, s.head(B)));
  assert.equal(s.job(A).basedOn?.job, B);
  assert.equal(s.job(A).stage, "plan");
});

test("a crash before the merge: go says the code is missing instead of claiming it", async () => {
  const s = await jobs();
  await s.ok("check", B);
  await s.ok("reviewers", B, "1");
  s.set(A, { stage: "plan", basedOn: { job: B, sha: s.head(B) } });
  const r = await s.run("go", A, "--self");
  assert.equal(r.code, 3);
  assert.match(r.err, new RegExp(`git merge --no-ff ${s.head(B)}`));
  assert.equal(s.job(A).basedOn.job, B);
});

test("a merge of the lead's own in progress is not aborted", async () => {
  const s = await jobs();
  commit(s.repo, { "src/a.ts": "main\n" });
  commit(s.wt(A), { "src/a.ts": "mine\n" });
  assert.throws(() => git(s.wt(A), "merge", "main"));
  const inProgress = git(s.wt(A), "rev-parse", "MERGE_HEAD");
  await s.ok("check", B);
  await s.ok("reviewers", B, "1");
  assert.equal((await s.run("go", A, "--self")).code, 3);
  assert.equal(git(s.wt(A), "rev-parse", "MERGE_HEAD"), inProgress);
  assert.deepEqual([s.job(A).stage, s.job(A).basedOn], ["waiting", undefined]);
});

test("built goes when the spec goes back or the job builds on another; a base that builds on another is no base", async () => {
  const s = await jobs();
  await s.ok("check", B);
  await s.ok("reviewers", B, "1");
  await s.ok("hold", B, "spec", "check");
  writeFiles(s.dir(B), { "note.md": "again\n" });
  await s.ok("rework", B, join(s.dir(B), "note.md"), "--again");
  assert.equal(s.job(B).built, undefined);
  s.set(B, { stage: "plan", built: s.head(B), basedOn: { job: C, sha: s.head(B) } });
  assert.equal((await s.ok("overlap", A)).r.base, undefined);
  s.set(B, { basedOn: undefined });
  s.set(A, { built: "old" });
  await s.ok("go", A, "--self");
  assert.deepEqual([s.job(A).basedOn.job, s.job(A).built], [B, undefined]);
});

test("the note of a failed main merge is not lost when the job then starts on another branch", async () => {
  const s = await jobs();
  await s.ok("check", B);
  await s.ok("reviewers", B, "1");
  const c = s.ctx();
  const { goJob } = await import("../src/commands/go.js");
  await goJob(c, s.repo, A, { self: false, note: "factory job rebase 001-export first: main conflicts with your branch" });
  assert.equal(sends(c)[0][2], "go – builds on 002-import, which is in review: its code is in your branch; factory job rebase 001-export first: main conflicts with your branch");
});

test("a small job: what comes from main is not its own, neither before nor after the merge of the base", async () => {
  const s = await jobs();
  // main moves on before 001 starts: its branch has a newer main than the base has.
  commit(s.repo, { "ui/new.css": "main\n" });
  await s.ok("job", "rebase", A);
  await s.ok("check", B);
  await s.ok("reviewers", B, "1");
  s.set(A, { size: "S" });
  await s.ok("go", A, "--self");
  await s.ok("task", "start", A, "t1-a");
  commit(s.wt(A), { "src/schema.d.ts": "mine\n" });
  assert.deepEqual((await s.ok("task", "merge", A, "t1-a")).r.files, ["src/schema.d.ts"]);
  assert.deepEqual((await s.ok("check", A)).r.components, ["core"]);
  // The base merges with a review fix in the same file: the lead resolves, then runs task merge, then rebase.
  commit(s.wt(B), { "src/schema.d.ts": "review fix\n" });
  await mergeBase(s);
  assert.equal((await s.run("job", "rebase", A)).code, 3);
  assert.throws(() => git(s.wt(A), "merge", "main"));
  commit(s.wt(A), { "src/schema.d.ts": "both\n" }, "resolved");
  assert.deepEqual((await s.ok("task", "merge", A, "t1-a")).r.files, ["src/schema.d.ts"]);
  await s.ok("job", "rebase", A);
});

test("a job of the run never waits for a fill job; the fill job waits for the run's", async () => {
  const s = await jobs();
  s.set(A, { night: "n1" });
  s.set(B, { night: "n1", fill: true });
  assert.equal((await s.ok("go", A, "--self")).r.wait, null);
  s.set(B, { stage: "spec" });
  assert.equal((await s.run("go", B, "--self")).r.wait, A);
});

test("a fill job of an earlier night blocks like any job", async () => {
  const s = await jobs();
  s.set(A, { night: "n2" });
  s.set(B, { night: "n1", fill: true });
  assert.equal((await s.run("go", A, "--self")).r.wait, B);
});

test("a fill job starts early on a job of the run, never the other way round", async () => {
  const s = await jobs();
  s.set(A, { night: "n1" });
  s.set(B, { night: "n1", fill: true, built: s.head(B) });
  const r = (await s.ok("go", A, "--self")).r;
  assert.deepEqual([r.wait, s.job(A).basedOn], [null, undefined]);
  commit(s.wt(A), { "src/a.ts": "run\n" });
  s.set(A, { built: s.head(A) });
  s.set(B, { stage: "spec", built: undefined });
  assert.equal((await s.ok("go", B, "--self")).r.basedOn, A);
});
