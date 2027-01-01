// The rules of staging (src/staging.js): what is due, who may merge, which check a merge needs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateConfig } from "../src/config.js";
import { advanceMergeQueue } from "../src/merge-queue.js";
import { addMerge, checkDue, mayMerge, mergeCheck, noteGreen, noteRed, queueClosed, sameCode, stagingOf, suspects, wantCheck } from "../src/staging.js";
import { commit, git } from "./helpers/git-repo.js";
import { STAGING, patchBoard, shaOf, stagingJob } from "./helpers/staging-setup.js";

const ON = validateConfig(STAGING), OFF = validateConfig({ version: 1 });
const RED = { sha: "b".repeat(40), at: "2026-12-10T12:00:00Z", check: "check-2", steps: [{ component: "core", kind: "test", command: "true" }] };
const merges = (/** @type {number} */ n) => Array.from({ length: n }, (_, i) => ({ job: `00${i}-a`, sha: "a".repeat(40) }));
const board = (/** @type {object|undefined} */ staging) => /** @type {any} */ ({ staging });
const job = (/** @type {object} */ more = {}) => /** @type {any} */ ({ id: "001-export", ...more });
const sent = (/** @type {any} */ c) => c.calls.filter((/** @type {any} */ x) => x.cmd === "hc" && x.args[0] === "send").map((/** @type {any} */ x) => x.args.join(" "));

test("a check is due after `every` merges or when somebody asked; while it is red only when asked", () => {
  assert.equal(checkDue(board({ merges: merges(9) }), ON), null);
  assert.equal(checkDue(board({ merges: merges(10) }), ON), "10 merges since the last green check");
  assert.equal(checkDue(board({ merges: merges(10) }), OFF), null);
  assert.equal(checkDue(board({ merges: merges(2) }), validateConfig({ ...STAGING, staging: { every: 2 } })), "2 merges since the last green check");
  assert.equal(checkDue(board({ merges: merges(10), red: RED }), ON), null);
  assert.equal(checkDue(board({ red: RED, wanted: { why: "the human asked", n: 1 } }), ON), "the human asked");
  assert.equal(checkDue(board(undefined), ON), null);
});

test("the queue is closed at the limit for everybody, and while staging is red for all but a repair", () => {
  assert.equal(queueClosed(board({ merges: merges(9) }), ON), null);
  assert.equal(queueClosed(board({ merges: merges(50), red: RED }), OFF), null);
  const full = board({ merges: merges(10) }), red = board({ merges: merges(10), red: RED });
  assert.match(queueClosed(full, ON)?.text ?? "", /^10 merges since the last green check of staging/);
  assert.match(queueClosed(red, ON)?.text ?? "", /^staging is red since bbbbbbb \(check-2\): only a repair merges$/);
  assert.deepEqual([mayMerge(full, ON, job()), mayMerge(full, ON, job({ repair: true })), mayMerge(red, ON, job()), mayMerge(red, ON, job({ repair: true }))], [false, false, false, true]);
});

test("a merge needs the whole steps of what it touches; everything when it changes the checks or repairs, and always without staging", () => {
  assert.deepEqual(mergeCheck(ON, job(), ["src/a.ts"]), { flag: "--merge", why: null });
  for (const f of ["factory/project.json", ".gitattributes", "src/.gitattributes"]) assert.deepEqual(mergeCheck(ON, job(), ["src/a.ts", f]), { flag: "--full", why: `it changes ${f}` });
  assert.equal(mergeCheck(ON, job({ repair: true }), ["src/a.ts"]).flag, "--full");
  assert.deepEqual(mergeCheck(OFF, job(), ["src/a.ts"]), { flag: "--full", why: null });
});

test("sameCode: only what the factory writes at a merge may differ", async () => {
  const s = await stagingJob(), c = s.ctx(), start = shaOf(s);
  commit(s.repo, { "factory/history/001-export/spec.md": "x", "factory/backlog.md": "x", "factory/later.md": "x", "factory/lessons.md": "x", "factory/decisions.md": "x",
    "factory/acceptance-tests.json": "{}", "factory/capabilities/cap-a.md": "x" });
  const notes = shaOf(s);
  assert.equal(await sameCode(c, s.repo, start, notes), true);
  commit(s.repo, { "factory/project.json": JSON.stringify({ ...STAGING, maxParallel: 4 }) });
  assert.equal(await sameCode(c, s.repo, notes, shaOf(s)), false);
  commit(s.repo, { "src/types.ts": "c\n" });
  assert.equal(await sameCode(c, s.repo, shaOf(s, "HEAD~1"), shaOf(s)), false);
  assert.equal(await sameCode(c, s.repo, start, "f".repeat(40)), false, "a commit nobody knows");
});

/** Three merges in a row, on the board too. */
async function threeMerges() {
  const s = await stagingJob();
  /** @type {string[]} */
  const shas = [];
  for (const [i, file] of ["src/a.ts", "ui/b.ts", "src/c.ts"].entries()) {
    git(s.repo, "checkout", "-q", "-b", `j${i}`);
    commit(s.repo, { [file]: `${i}\n` });
    git(s.repo, "checkout", "-q", "staging");
    git(s.repo, "merge", "-q", "--no-ff", "-m", `j${i}`, `j${i}`);
    shas.push(shaOf(s));
  }
  patchBoard(s, (b) => { for (const [i, sha] of shas.entries()) addMerge(b, `00${i + 2}-j`, sha); });
  return { s, shas };
}
const jobsOf = (/** @type {any} */ b) => stagingOf(b).merges.map((m) => m.job);

test("a green check counts for the merges its commit holds; those that came meanwhile still wait for theirs", async () => {
  const { s, shas } = await threeMerges();
  await noteGreen(s.ctx(), s.repo, { sha: shas[1], check: "check-1" });
  assert.deepEqual([jobsOf(s.board()), s.board().staging.green.sha], [["004-j"], shas[1]]);
  await noteGreen(s.ctx(), s.repo, { sha: shas[0], check: "check-2" });
  assert.equal(s.board().staging.green.sha, shas[1], "an older commit does not take its place");
});

test("red at a commit that a later green one holds is over already; a later green one heals it", async () => {
  const { s, shas } = await threeMerges();
  const at = "2026-12-10T12:00:00Z", steps = RED.steps;
  assert.equal((await noteRed(s.ctx(), s.repo, { sha: shas[0], at, check: "check-1", steps })).red, true);
  await noteGreen(s.ctx(), s.repo, { sha: shas[1], check: "check-2" });
  assert.equal(s.board().staging.red, null);
  assert.equal((await noteRed(s.ctx(), s.repo, { sha: shas[0], at, check: "check-3", steps })).red, false);
  assert.equal(s.board().staging.red, null);
});

test("a wish is answered only by the check that began after it", async () => {
  const { s, shas } = await threeMerges();
  assert.equal(await wantCheck(s.ctx(), s.repo, "a night begins"), true);
  const { n } = s.board().staging.wanted;
  await wantCheck(s.ctx(), s.repo, "capability cap-a");
  await noteGreen(s.ctx(), s.repo, { sha: shas[0], check: "check-1", n });
  assert.equal(s.board().staging.wanted.why, "capability cap-a");
  await noteGreen(s.ctx(), s.repo, { sha: shas[2], check: "check-2", n: n + 1 });
  assert.equal(s.board().staging.wanted, null);
  assert.equal(await wantCheck(s.ctx(), s.repo, "a night has ended"), false, "green already");
  assert.equal(await wantCheck(s.ctx(), s.repo, "the human asked", { force: true }), true);
});

test("no check is asked for while it is red, but by the human", async () => {
  const { s, shas } = await threeMerges();
  await noteRed(s.ctx(), s.repo, { sha: shas[2], at: RED.at, check: "check-1", steps: RED.steps });
  assert.equal(await wantCheck(s.ctx(), s.repo, "a night begins"), false);
  assert.equal(await wantCheck(s.ctx(), s.repo, "the human asked", { force: true }), true);
});

test("the merges behind a red step: those the checked commit holds and whose files touch it", async () => {
  const { s, shas } = await threeMerges();
  const src = (/** @type {string[]} */ files) => files.some((f) => f.startsWith("src/"));
  assert.deepEqual(await suspects(s.ctx(), s.repo, stagingOf(s.board()), shas[2], src), ["002-j", "004-j"]);
  assert.deepEqual(await suspects(s.ctx(), s.repo, stagingOf(s.board()), shas[1], src), ["002-j"]);
});

test("red: the job that merges gives its turn back and hears why, and a repair gets it although it is not the first", async () => {
  const s = await stagingJob();
  patchBoard(s, (b) => {
    b.jobs[0].stage = "merging";
    b.jobs.push({ ...b.jobs[0], id: "002-fix", branch: "factory/002-fix", lead: "aa-2 lead", stage: "merge-queue", repair: true });
    b.mergeQueue = ["001-export", "002-fix"];
  });
  const c = s.ctx();
  await noteRed(c, s.repo, { sha: shaOf(s), at: RED.at, check: "check-1", steps: RED.steps });
  assert.deepEqual([s.board().jobs[0].stage, s.board().mergeQueue], ["merge-queue", ["001-export", "002-fix"]]);
  assert.match(sent(c)[0], /the staging branch is red, only a repair merges now: wait/);
  const d = s.ctx();
  assert.equal(await advanceMergeQueue(d, s.repo), "002-fix");
  assert.match(sent(d)[0], /rebase onto staging and rerun what changed/);
});

test("at the limit nobody gets the turn, and the first one does after a green check", async () => {
  const s = await stagingJob({ config: { staging: { every: 1 } } });
  patchBoard(s, (b) => {
    b.jobs[0].stage = "merge-queue";
    b.mergeQueue = ["001-export"];
    addMerge(b, "000-a", shaOf(s));
  });
  assert.equal(await advanceMergeQueue(s.ctx(), s.repo), null);
  await noteGreen(s.ctx(), s.repo, { sha: shaOf(s), check: "check-1" });
  assert.equal(await advanceMergeQueue(s.ctx(), s.repo), "001-export");
});
