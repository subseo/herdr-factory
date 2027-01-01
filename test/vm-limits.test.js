// src/vm-limits.js: what a run in a VM used, and what ends it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { limitText, overLimit, parseSample, useOf, withSpace } from "../src/vm-limits.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { commit } from "./helpers/git-repo.js";
import { lastJson } from "./helpers/job-setup.js";
import { assertClean, core, msb, step, vmJob } from "./helpers/vm-job.js";

const proc = (/** @type {{cpu?: number, steal?: number, freeKb?: number, kills?: number}} */ { cpu = 0, steal = 0, freeKb = 6 * 2 ** 20, kills = 0 } = {}) => ({
  stat: `cpu  ${cpu * 100} 0 0 999 5 0 0 ${steal * 100} 0 0\ncpu0 1 2 3\n`, meminfo: `MemTotal:       ${8 * 2 ** 20} kB\nMemFree: 1 kB\nMemAvailable:   ${freeKb} kB\n`, vmstat: `nr_x 1\noom_kill ${kills}\n` });
const sample = (/** @type {number} */ minute, /** @type {Parameters<typeof proc>[0]} */ p) => /** @type {import("../src/vm-limits.js").Sample} */ (parseSample(Object.values(proc(p)).join(""), minute * 60_000));

test("AC9 a sample: CPU time, waiting for a core, memory without cached files, kills; anything else is none", () => {
  assert.deepEqual(sample(1, { cpu: 12, steal: 3, kills: 2 }), { at: 60_000, cpu: 12, steal: 3, usedGb: 2, kills: 2 });
  for (const text of ["", "cpu x y\n", "error"]) assert.equal(parseSample(text, 0), null);
});

test("AC9 the limit is CPU time of all cores, not the clock; a run that does nothing for 10 min ends too", () => {
  const room = { cores: 4, minutes: 30 };
  assert.equal(overLimit([sample(0, {}), sample(85, { cpu: 4 * 30 * 60 - 1 })], room), null, "slow on a busy machine");
  assert.equal(overLimit([sample(0, { cpu: 5 }), sample(20, { cpu: 4 * 30 * 60 + 5 })], room), "cpu");
  assert.equal(overLimit([sample(0, { cpu: 5 }), sample(20, { cpu: 4 * 30 * 60 })], room), null, "what was before the run does not count");
  assert.equal(overLimit([sample(0, {}), sample(1, { cpu: 50 }), sample(11, { cpu: 55 })], room), "idle");
  assert.equal(overLimit([sample(0, {}), sample(1, { cpu: 50 }), sample(11, { cpu: 57 })], room), null);
  assert.equal(overLimit([sample(0, {}), sample(9, {})], room), null);
  assert.equal(overLimit([], room), null);
});

test("AC8 what a run used; disturbed when it waited for a core over a tenth of its time", () => {
  assert.deepEqual(useOf([sample(0, { cpu: 1 }), sample(1, { cpu: 50, freeKb: 2 ** 20 }), sample(2, { cpu: 91, steal: 10 })]), { cpuSeconds: 90, peakGb: 7, waitedForCpu: 0.1 });
  assert.deepEqual(useOf([sample(0, {}), sample(2, { cpu: 80, steal: 20, kills: 1 })]), { cpuSeconds: 80, peakGb: 2, waitedForCpu: 0.2, disturbed: true, outOfMemory: true });
  assert.deepEqual([useOf([]), useOf([sample(0, {})])], [{}, {}]);
});

test("AC9 the texts", () => {
  assert.deepEqual([limitText({ limit: "cpu", cores: 4 }, 30), limitText({ limit: "idle" }, 30), limitText({ limit: "clock" }, 30), limitText({}, 30)],
    ["after it had used 30 min of 4 cores", "after it had done nothing for 10 min", "after 90 min", "after 30 min"]);
});

/** What the VMs say of themselves from now on. @param {Parameters<typeof proc>[0]} p */
function say(p) {
  mkdirSync(join(msb.state, "proc"), { recursive: true });
  for (const [name, text] of Object.entries(proc(p))) writeFileSync(join(msb.state, "proc", name), text);
}

test("AC9 a check ends a step that used up its CPU time, says why, and does not repeat it; the result has what it used", async () => {
  const s = await vmJob(core({ test: "echo begins; [ ! -e src/loop.ts ] || sleep 31" }));
  say({ cpu: 1 });
  const fine = await s.check();
  assert.deepEqual([step(fine.r, "test").cpuSeconds, step(fine.r, "test").cores, step(fine.r, "test").memoryGb, fine.r.machine], [0, 4, 8, { cpu: "Test CPU", cores: 24 }]);
  commit(s.jobWt, { "src/loop.ts": "x\n" });
  const c = s.ctx();
  /** Its use, and the disk of this machine. @type {Set<() => unknown>} */
  const ticks = new Set();
  c.every = (_, fn) => { ticks.add(fn); return () => { ticks.delete(fn); }; };
  const done = main(["check", "001-export", "--json"], c);
  // Once the test runs, its VM has used more than it may.
  while (!ticks.size) await new Promise((r) => { setTimeout(r, 5); });
  const timer = setInterval(() => { if (msb.calls().some((a) => a.at(-1) === "echo begins; [ ! -e src/loop.ts ] || sleep 31" )) say({ cpu: 1e6 }); for (const tick of ticks) tick(); }, 20);
  assert.equal(await done, 1);
  clearInterval(timer);
  const r = lastJson(c), st = step(r, "test");
  assert.deepEqual([st.code, st.timedOut, st.limit, st.runs], [124, true, "cpu", undefined]);
  assertClean(s);
});

test("a full disk explains a run that failed by itself, also with a limit's exit code, and none that a limit has ended", async () => {
  const c = fakeCtx({ cwd: "/", home: "/none" });
  c.freeDiskGb = async () => 1;
  c.every = () => () => {};
  const run = (/** @type {{code: number, timedOut?: true, tooMuch?: true}} */ result, /** @type {Promise<void>|undefined} */ endWhen = undefined) =>
    withSpace(c, endWhen, async () => { await endWhen; return result; }, "/x/check-1.log");
  for (const code of [1, 124, 125]) await assert.rejects(run({ code }), new RegExp(`only 1 GB are free .*failed \\(exit ${code}\\), and that may be why, its output is in /x/check-1\\.log`));
  for (const result of /** @type {const} */ ([{ code: 0 }, { code: 124, timedOut: true }, { code: 125, tooMuch: true }])) assert.deepEqual(await run(result), result);
  assert.deepEqual(await run({ code: 125 }, Promise.resolve()), { code: 125 }, "somebody else has ended it, and knows why");
});
