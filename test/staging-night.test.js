// A night run in a project with staging: both its ends ask for a check, its report says how staging stands, and a red staging ends it when repairs do not help.
import { test } from "node:test";
import assert from "node:assert/strict";
import { autopilotStep } from "../src/commands/next.js";
import { loadConfig } from "../src/config.js";
import { nightDone } from "../src/night.js";
import { closeNight } from "../src/night-run.js";
import { patchBoard, run, shaOf, stagingJob, started } from "./helpers/staging-setup.js";

const RED = { sha: "b".repeat(40), at: "2026-12-10T12:00:00Z", check: "check-2", steps: [{ component: "core", kind: "test", command: "true" }] };
const NIGHT = { run: "2026-12-10", cap: null, titles: ["Export"], decide: false, jobs: ["001-export"], started: "2026-12-10T10:00:00Z", until: null, autoBefore: { on: false, left: null }, linesBefore: [], accepted: null, decisions: [], reported: false };
const job = (/** @type {string} */ id, /** @type {object} */ more = {}) => ({ id, feature: id, branch: id, stage: "check", waitingFor: null, lead: null, space: null, ...more });
/** @param {object[]} jobs @param {object} [staging] */
const board = (jobs, staging = { red: RED }) => /** @type {any} */ ({ jobs, queue: [], mergeQueue: [], staging, night: { ...NIGHT, jobs: jobs.map((/** @type {any} */ j) => j.id) } });
const over = (/** @type {any} */ b) => nightDone(b, [], () => false, 3);

test("a run goes on while a repair may still come, and ends after two that did not help or one that waits for the human", () => {
  const waits = job("001-export", { stage: "merge-queue" }), fix = (/** @type {string} */ id, /** @type {object} */ more) => job(id, { repair: true, ...more });
  assert.equal(over(board([waits])), null);
  assert.equal(over(board([waits, fix("002-a", { stage: "merged", mergedAt: "2026-12-10T13:00:00Z" })])), null);
  assert.equal(over(board([waits, fix("002-a", { stage: "merged", mergedAt: "2026-12-10T13:00:00Z" }), fix("003-b", { stage: "merged", mergedAt: "2026-12-10T13:00:00Z" })])), "staging is still red after 2 repairs");
  const before = { stage: "merged", mergedAt: "2026-12-10T11:00:00Z" };
  assert.equal(over(board([waits, fix("002-a", before), fix("003-b", before)])), null, "those mended an earlier red");
  assert.equal(over(board([waits, fix("002-a", { stage: "merged", mergedAt: "2026-12-10T13:00:00Z" }), fix("003-b", { stage: "merged", mergedAt: "2026-12-10T13:00:00Z" })], {})), null, "green again");
  assert.equal(over(board([waits, fix("002-a", { stage: "needs-human", parked: { why: "?", at: "", stage: "build", waitingFor: null } })])), "staging is red and its repair 002-a waits for the human");
  assert.equal(over(board([waits], { failed: { why: "x", at: "" } })), "the check of staging could not run");
});

test("the end of a run asks for a check, but not of code that is green; its report says how staging stands", async () => {
  const s = await stagingJob();
  patchBoard(s, (b) => { b.night = { ...NIGHT, until: "2026-12-10T11:00:00Z" }; });
  const c = s.ctx();
  assert.equal(await closeNight(c, s.repo), "its time is over");
  assert.equal(s.board().staging.wanted.why, "the night run has ended");
  assert.equal(started(c).length, 1);
  patchBoard(s, (b) => { b.night = NIGHT; b.staging = { green: { sha: shaOf(s), at: "2026-12-10T12:00:00Z", check: "check-1" } }; });
  const r = await run(s, "night", "stop");
  assert.deepEqual([r.code, started(r.c), s.board().staging.wanted ?? null], [0, [], null]);
  patchBoard(s, (b) => { b.staging.red = RED; });
  const report = (await run(s, "night", "report")).data.report;
  assert.match(report, /^## Staging\n- staging: green at .* \(check-1, 2026-12-10T12:00\), 0 of 10 merges since then\n- staging is red at bbbbbbb \(check-2\): core test/m);
});

test("the watch reminds of the repair: to make one, and to start it with all slots taken", async () => {
  const s = await stagingJob({ config: { maxParallel: 1 } }), config = await loadConfig(s.repo);
  patchBoard(s, (b) => { b.auto = { on: true, left: null }; b.staging = { red: RED }; });
  assert.match((await autopilotStep(s.ctx(), s.repo, s.board(), config))?.run ?? "", /^factory job new --repair --diagnose/);
  await run(s, "job", "new", "--repair", "mend");
  assert.equal((await autopilotStep(s.ctx(), s.repo, s.board(), config))?.run, "factory job start 002-mend");
});
