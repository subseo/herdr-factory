// While a restart keeps a job paused the autopilot starts nothing, and factory watch says nothing about either (src/restart.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { lastJson, sends } from "./helpers/job-setup.js";
import { nightRepo } from "./helpers/night.js";
import { RUN, pausedJob } from "./helpers/paused.js";

const MIN = 60_000, START = Date.parse("2026-12-10T12:00:00Z");
const JOB = { id: "001-old", feature: "old", branch: "factory/001-old", stage: "build", capability: null, waitingFor: null, lead: "lead-mr001", space: null, preset: null, specCheck: false, review: null };

test("AC4 with a paused job the autopilot starts nothing, in a night run too, and names it", async () => {
  for (const night of [false, true]) {
    const s = await nightRepo({ maxParallel: 3 });
    if (night) await s.start("all");
    s.setBoard((b) => { b.auto = { on: true, left: null }; b.jobs = [{ ...JOB, herdrRun: "old" }, { ...JOB, id: "002-old", herdrRun: "old" }]; });
    const before = s.board();
    const c = s.ctx({ herdrRun: RUN });
    assert.equal(await main(["next", "--auto", "--json"], c), 0, c.errors.join());
    assert.deepEqual([lastJson(c).started, lastJson(c).reason], [false, "2 jobs are paused since the restart: 001-old, 002-old"]);
    assert.deepEqual(s.board(), before);
    // The same jobs of this run do not stop it.
    s.setBoard((b) => { for (const j of b.jobs) j.herdrRun = "now"; });
    const free = s.ctx({ herdrRun: RUN });
    assert.equal(await main(["next", "--auto", "--json"], free), 0, free.errors.join());
    assert.equal(lastJson(free).started, true, lastJson(free).reason);
  }
});
test("the human's own factory next starts a job while another one is paused", async () => {
  const s = await nightRepo({ maxParallel: 3 });
  s.setBoard((b) => { b.jobs = [{ ...JOB, herdrRun: "old" }]; });
  const c = s.ctx({ herdrRun: RUN });
  assert.equal(await main(["next", "--json"], c), 0, c.errors.join());
  assert.equal(lastJson(c).started, true);
});

/** Runs factory watch for `n` rounds of 5 min, then the jobs are merged and it ends; the texts it sent, with the minute. @param {Awaited<ReturnType<typeof pausedJob>>} s @param {number} n @param {(round: number) => void} [each] */
async function watch(s, n, each) {
  let t = START, round = 0, guard = 0;
  const c = s.ctx({ now: () => new Date(t) });
  /** @type {[number, string][]} */
  const said = [];
  let seen = 0;
  c.sleep = async (/** @type {number} */ ms) => {
    for (const a of sends(c).slice(seen)) said.push([(t - START) / MIN, a[2]]);
    seen = sends(c).length;
    // A loop that never ends would hang the suite: sleep returns at once here.
    if (++guard > 60) { throw new Error(`the watch does not end: ${c.errors.at(-1)}`); }
    t += ms;
    if (ms < MIN) return;
    round++;
    each?.(round);
    if (round >= n) s.edit((b) => { b.auto = { on: false, left: null }; for (const j of b.jobs) j.stage = "merged"; });
  };
  assert.equal(await main(["watch"], c), 0, c.errors.join("\n"));
  return said;
}
/** A second job of the current run whose lead ended its turn. @param {any} b */
const running = (b) => b.jobs.push({ ...b.jobs[0], id: "002-now", branch: "factory/002-now", lead: "lead-mr002", herdrRun: "now" });

test("AC5 the watch says nothing about a paused job and the autopilot, and reports a stalled job of this run", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  writeFileSync(join(s.repo, "factory/backlog.md"), "# Backlog\n\n- [ ] Ready\n");
  s.edit((b) => { b.auto = { on: true, left: null }; });
  assert.deepEqual(await watch(s, 5), []);
  s.edit((b) => { b.auto = { on: true, left: null }; b.jobs[0].stage = "build"; running(b); });
  s.live.push({ address: "t2", name: "lead-mr002", cwd: s.repo, agent: "claude-code", state: "live", status: "done", turn: 1 });
  const said = await watch(s, 5);
  assert.deepEqual(said.map(([m, text]) => [m, text.split(" – ")[0]]), [[15, "stalled: 002-now"]]);
});
test("AC5 a job that was started again gets its 15 minutes from then on", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  const said = await watch(s, 8, (round) => { if (round === 3) s.edit((b) => { b.jobs[0].herdrRun = "now"; }); });
  assert.deepEqual(said.map(([m]) => m), [30]);
});
