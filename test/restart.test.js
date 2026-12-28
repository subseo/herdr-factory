// Which herdr run this is, and which jobs are from before it: after a restart they wait for the human (src/restart.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findHerdrRun } from "../src/herdr-run.js";
import { assertNotPaused, isFromBefore, pausedJobs, restartLine } from "../src/restart.js";
import { FactoryError } from "../src/errors.js";
import { fakeCtx } from "./helpers/fake-ctx.js";

/**
 * A folder that looks like /proc. @param {Record<number, {comm: string, ppid: number, start?: number}>} processes
 * @param {{boot?: string, btime?: number}} [machine]
 */
function procWith(processes, { boot = "boot-1", btime = 1_798_000_000 } = {}) {
  const proc = mkdtempSync(join(tmpdir(), "fx-proc-"));
  mkdirSync(join(proc, "sys/kernel/random"), { recursive: true });
  writeFileSync(join(proc, "sys/kernel/random/boot_id"), `${boot}\n`);
  writeFileSync(join(proc, "stat"), `cpu  1 2 3\nbtime ${btime}\nprocesses 9\n`);
  for (const [pid, { comm, ppid, start = 100 }] of Object.entries(processes)) {
    mkdirSync(join(proc, pid));
    writeFileSync(join(proc, pid, "comm"), `${comm}\n`);
    writeFileSync(join(proc, pid, "stat"), `${pid} (${comm}) S ${ppid} 1 1 0 -1 4194560 1 1 1 1 1 1 1 1 20 0 1 0 ${start} 5000 100 18446744073709551615\n`);
  }
  return proc;
}
const CHAIN = { 50: { comm: "node", ppid: 40 }, 40: { comm: "a) S 1 (b", ppid: 30 }, 30: { comm: "herdr-core", ppid: 2, start: 10550 }, 2: { comm: "systemd", ppid: 1 }, 1: { comm: "systemd", ppid: 0 } };

test("AC1 the herdr process above this one names the run: boot, pid and start", async () => {
  assert.deepEqual(await findHerdrRun(procWith(CHAIN), 50), { id: "boot-1:30:10550", at: 1_798_000_000_000 + 105_500 });
  assert.equal((await findHerdrRun(procWith(CHAIN, { boot: "boot-2" }), 50))?.id, "boot-2:30:10550");
  assert.equal((await findHerdrRun(procWith({ ...CHAIN, 30: { ...CHAIN[30], start: 7 } }), 50))?.id, "boot-1:30:7");
  const { 30: hold, ...rest } = CHAIN;
  assert.equal((await findHerdrRun(procWith({ ...rest, 31: hold, 40: { comm: "sh", ppid: 31 } }), 50))?.id, "boot-1:31:10550");
});
test("AC1 without herdr above, without /proc, and in a loop of parents there is none", async () => {
  assert.equal(await findHerdrRun(procWith({ ...CHAIN, 30: { comm: "bash", ppid: 2 } }), 50), null);
  assert.equal(await findHerdrRun(join(tmpdir(), "fx-no-such-proc"), 50), null);
  assert.equal(await findHerdrRun(procWith({ 50: { comm: "node", ppid: 40 }, 40: { comm: "sh", ppid: 50 } }), 50), null);
});

const RUN = { id: "boot-1:30:7", at: Date.parse("2026-12-26T09:36:00Z") };
/** A repo folder with jobs and their lead.json. @param {{id: string, stage: string, herdrRun?: string, updated?: string|null}[]} rows */
function repoWith(rows) {
  const repo = mkdtempSync(join(tmpdir(), "fx-restart-"));
  for (const { id, updated } of rows) {
    if (updated === undefined) continue;
    mkdirSync(join(repo, "factory/jobs", id, "status"), { recursive: true });
    writeFileSync(join(repo, "factory/jobs", id, "status/lead.json"), updated === null ? "{broken" : JSON.stringify({ updated }));
  }
  const jobs = rows.map(({ updated: _, ...job }) => ({ feature: "x", lead: "lead-x", space: null, ...job }));
  return { repo, board: /** @type {any} */ ({ jobs }) };
}
/** @param {string} repo @param {{id: string, at: number}|null} herdrRun */
const ctxOf = (repo, herdrRun = RUN) => fakeCtx({ cwd: repo, herdrRun });

test("AC2 a running job of another herdr run is paused, whatever its stage; one that rests or waits for the human is not", async () => {
  for (const [stage, paused] of /** @type {[string, boolean][]} */ ([["spec", true], ["plan", true], ["waiting", true], ["review", true], ["merge-queue", true], ["merging", true],
    ["queued", false], ["merged", false], ["split", false], ["needs-human", false]])) {
    const { repo, board } = repoWith([{ id: "001-a", stage, herdrRun: "boot-0:30:7" }]);
    assert.deepEqual([...await pausedJobs(ctxOf(repo), repo, board)], paused ? ["001-a"] : [], stage);
  }
});
test("AC2 a job started in this run is not paused, and without a known run none is", async () => {
  const { repo, board } = repoWith([{ id: "001-a", stage: "spec", herdrRun: RUN.id }, { id: "002-b", stage: "spec", herdrRun: "old" }]);
  assert.deepEqual([...await pausedJobs(ctxOf(repo), repo, board)], ["002-b"]);
  assert.deepEqual([...await pausedJobs(ctxOf(repo, null), repo, board)], []);
});
test("AC3 a job without a stored run is from before when its lead.json is older than herdr's process, or names no time", async () => {
  for (const [updated, before] of /** @type {[string|null|undefined, boolean][]} */ ([["2026-12-26T09:30:00Z", true], ["2026-12-26T09:40:00Z", false], [undefined, false], [null, true], ["no time", true]])) {
    const { repo, board } = repoWith([{ id: "001-a", stage: "spec", updated }]);
    assert.equal(await isFromBefore(repo, board.jobs[0], RUN), before, String(updated));
  }
  const { repo, board } = repoWith([{ id: "001-a", stage: "needs-human", herdrRun: "old" }]);
  assert.equal(await isFromBefore(repo, board.jobs[0], RUN), true, "also a job that waits for the human");
});
test("AC6 the refusal for a paused job is exit 3 and says who starts it", async () => {
  const { repo, board } = repoWith([{ id: "001-a", stage: "spec", herdrRun: "old" }, { id: "002-b", stage: "spec", herdrRun: RUN.id }]);
  await assert.rejects(assertNotPaused(ctxOf(repo), repo, board.jobs[0]), (e) => {
    assert.ok(e instanceof FactoryError);
    assert.deepEqual([e.message, e.code], ["001-a is paused since the restart: the human starts it with /factory resume", 3]);
    return true;
  });
  await assertNotPaused(ctxOf(repo), repo, board.jobs[1]);
});
test("the restart line names the job, for a developer also the task", () => {
  assert.equal(restartLine("001-a"), "restart: all terminals ended. First run factory job state 001-a and follow it.");
  assert.equal(restartLine("001-a", "t1-x"), "restart: all terminals ended. First run factory job state 001-a --task t1-x and follow it.");
});
