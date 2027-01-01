// The autopilot in a night run, and the run's end.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createJob } from "../src/commands/job.js";
import { autopilotStep } from "../src/commands/next.js";
import { loadConfig } from "../src/config.js";
import { RUN, nightRepo } from "./helpers/night.js";

const DONE = "- [x] One (cap: cap-a) → 001-one\n";
const job = (/** @type {string} */ id, /** @type {object} */ o = {}) =>
  ({ id, feature: id, branch: `factory/${id}`, stage: "plan", capability: "cap-a", waitingFor: null, lead: `lead-x${id.slice(0, 3)}`, space: "sp", ...o });
const auto = (/** @type {any} */ s) => s.run("next", "--auto");

test("next --auto starts scope lines and what they wait for; other lines and capabilities wait", async () => {
  const s = await nightRepo({ maxParallel: 3, lines: "- [ ] Side job\n- [~] Later (cap: cap-b)\n- [ ] One (cap: cap-a, after: Helper)\n- [ ] Helper\n" });
  await s.start("cap-a", "--only");
  s.files({ "factory/backlog.md": s.read("factory/backlog.md").replace("- [ ] Side", "- [ ] New follow-up\n- [ ] Side") });
  assert.equal((await auto(s)).data.id, "001-helper");
  const r = await auto(s);
  assert.deepEqual([r.data.started, r.data.reason], [false, "no line of the night run can start"]);
});

test("the run ends when its lines are merged; next --auto starts nothing in that call and the old autopilot is back", async () => {
  const s = await nightRepo({ lines: `${DONE}- [ ] Side job\n` });
  s.setBoard((b) => { b.auto = { on: true, left: 1, mode: "supervised" }; b.jobs = [job("001-one")]; });
  await s.start("cap-a");
  assert.match((await auto(s)).data.reason, /no line of the night run can start/);
  s.files({ "factory/history/001-one/spec.md": "x" });
  s.setBoard((b) => { b.jobs[0].stage = "merged"; });
  const r = await auto(s);
  assert.equal(r.data.started, false);
  assert.match(r.data.reason, /^night run over \(every line is merged or parked\): factory night report/);
  assert.deepEqual([s.board().auto, s.board().night.ended], [{ on: true, left: 1, mode: "supervised" }, s.now.toISOString()]);
  assert.equal((await auto(s)).data.id, "002-side-job", "then the autopilot of before the run goes on");
});

test("the run ends when all that is left is parked or behind it, and when as many jobs are parked as there are slots", async () => {
  const s = await nightRepo({ lines: `${DONE}- [ ] Two (cap: cap-a, after: One)\n` });
  s.setBoard((b) => { b.jobs = [job("001-one")]; });
  await s.start("cap-a");
  await s.run("night", "park", "001-one", "?");
  assert.match((await auto(s)).data.reason, /every line is merged or parked/);
  const m = await nightRepo({ maxParallel: 1, lines: `${DONE}- [ ] Two (cap: cap-a)\n` });
  m.setBoard((b) => { b.jobs = [job("001-one")]; });
  await m.start("cap-a");
  await m.run("night", "park", "001-one", "?");
  assert.match((await auto(m)).data.reason, /1 job is parked and nothing runs/);
});

test("--until ends the run while a job still builds; a new run can start", async () => {
  const s = await nightRepo();
  s.setBoard((b) => { b.jobs = [job("001-one")]; });
  await s.start("cap-a", "--until", "23:59");
  s.now = new Date(s.now.getTime() + 24 * 3600e3);
  const before = s.read("factory/board.json");
  const c = await s.run("night", "check", "cap-a");
  assert.notEqual(c.data.points, undefined, "an expired run does not block the check");
  assert.equal(s.read("factory/board.json"), before, "and the check changes nothing");
  assert.match((await auto(s)).data.reason, /its time is over/);
  assert.equal(s.job("001-one").stage, "plan");
  assert.equal(s.board().auto.on, false);
});

test("factory status shows the run until its report was made", async () => {
  const s = await nightRepo();
  const night = async () => (await s.run("status")).data.night;
  assert.equal(await night(), undefined);
  await s.start("cap-a", "--decide");
  assert.deepEqual(await night(), { run: "2026-12-10", on: true, decide: true, until: null, ended: null });
  await s.run("night", "stop");
  assert.equal((await night()).on, false);
  await s.run("night", "report");
  assert.equal(await night(), undefined);
});

test("a line behind an unapproved capability stops only itself, and night check names it", async () => {
  const s = await nightRepo({ lines: "- [ ] A\n- [ ] B (after: Y)\n- [ ] C\n- [~] Y (cap: cap-b)\n" });
  assert.ok((await s.run("night", "check", "all")).data.points.includes("cap-b waits for the human's approval: B cannot start"));
  await s.start("all");
  for (const _ of [1, 2]) assert.equal((await s.run("next", "--auto")).data.started, true);
  assert.deepEqual(s.board().jobs.map((/** @type {any} */ j) => j.feature), ["A", "C"]);
  s.setBoard((b) => { for (const j of b.jobs) j.stage = "merged"; });
  s.files({ "factory/history/001-a/x": "", "factory/history/002-c/x": "" });
  const { report } = (await s.run("night", "report")).data;
  assert.match(report, /- Y: cap-b waits for your approval/);
  assert.match(report, /ended .*every line is merged or parked/);
});

test("the human's factory auto during a run or after its time outlives the run", async () => {
  const s = await nightRepo();
  s.setBoard((b) => { b.auto = { on: true, left: null }; });
  await s.start("cap-a");
  await s.run("auto", "off");
  await s.run("night", "stop");
  assert.deepEqual(s.board().auto, { on: false, left: null });

  s.setBoard((b) => { b.night = undefined; b.auto = { on: true, left: null }; });
  s.questions(undefined, "2026-12-10-2");
  await s.start("cap-a", "--until", "23:59");
  s.now = new Date(s.now.getTime() + 36 * 3600e3);
  await s.run("auto", "off");
  assert.ok(s.board().night.ended);
  await s.run("next", "--auto");
  assert.deepEqual(s.board().auto, { on: false, left: null });
  assert.equal(s.board().jobs.length, 0);
});

const FILL = "- [ ] Side job\n- [ ] Look (design)\n- [ ] Asked (spec check)\n- [ ] Other – more\n- [ ] One (cap: cap-a)\n- [ ] Two (cap: cap-a, after: One)\n";
/** A run on cap-a whose line One runs already. @param {string[]} args */
async function filling(...args) {
  const s = await nightRepo({ maxParallel: 3, lines: FILL });
  await s.start("cap-a", ...args);
  assert.equal((await auto(s)).data.id, "001-one");
  return s;
}
const merge = (/** @type {any} */ s, /** @type {string} */ id) => {
  s.files({ [`factory/history/${id}/spec.md`]: "x" });
  s.setBoard((/** @type {any} */ b) => { b.jobs.find((/** @type {any} */ j) => j.id === id).stage = "merged"; });
};
const parkedFill = (/** @type {string} */ id) => job(id, { capability: null, stage: "needs-human", waitingFor: "parked", fill: true, night: RUN,
  parked: { why: "?", at: "", stage: "build", waitingFor: null } });

test("two free slots start a fill job, one free slot none", async () => {
  const s = await filling();
  const r = await auto(s);
  assert.deepEqual([r.data.id, r.data.fill], ["002-side-job", true]);
  const j = s.job("002-side-job");
  assert.deepEqual([j.fill, j.night, j.specReview], [true, RUN, true]);
  assert.ok(s.board().night.jobs.includes("002-side-job"));
  assert.match(s.read("factory/backlog.md"), /^- \[x\] Side job → 002-side-job$/m);
  assert.equal(s.job("001-one").fill, undefined);
  const none = await auto(s);
  assert.deepEqual([none.code, none.data.started], [0, false]);
  const list = (await s.run("status")).data.jobs;
  assert.deepEqual(list.map((/** @type {any} */ x) => x.fill), [false, true]);
  const c = s.ctx();
  const { main } = await import("../src/cli.js");
  await main(["status"], c);
  assert.match(c.output.join("\n"), /^002-side-job .*\(fills a slot\)/m);
});

test("--only starts no fill job, and the watch names none", async () => {
  const s = await filling("--only");
  assert.match((await auto(s)).data.reason, /no line of the night run can start/);
  assert.equal(s.board().jobs.length, 1);
  assert.equal(await autopilotStep(s.ctx(), s.repo, s.board(), await loadConfig(s.repo)), null);
});

test("lines with design, spec check or a capability never fill", async () => {
  const s = await filling();
  s.files({ "factory/backlog.md": s.read("factory/backlog.md").replace("- [ ] Side job", "- [x] Side job → 009-side") });
  assert.equal((await auto(s)).data.id, "002-other");
});

test("a line of the run goes first again once it can start, also past parked fill jobs", async () => {
  const s = await filling();
  await auto(s);
  merge(s, "001-one");
  s.setBoard((b) => { b.jobs.push(parkedFill("003-x"), parkedFill("004-y"), parkedFill("005-z")); });
  const step = await autopilotStep(s.ctx(), s.repo, s.board(), await loadConfig(s.repo));
  assert.equal(step?.why, "Two can start");
  const r = await auto(s);
  assert.deepEqual([r.data.id, r.data.fill, s.job("006-two").fill], ["006-two", undefined, undefined]);
});

test("as many jobs waiting for the human as slots: no further fill job", async () => {
  const s = await filling();
  s.setBoard((b) => { b.jobs.push(parkedFill("003-x"), parkedFill("004-y"), parkedFill("005-z")); });
  assert.match((await auto(s)).data.reason, /no line of the night run can start/);
});

test("the run ends with a fill job still building; the report lists it", async () => {
  const s = await filling();
  await auto(s);
  merge(s, "001-one");
  s.files({ "factory/backlog.md": s.read("factory/backlog.md").replace("- [ ] Two (cap: cap-a, after: One)", "- [x] Two (cap: cap-a, after: One) → 003-two") });
  s.setBoard((b) => { b.jobs.push(job("003-two", { stage: "merged" })); b.jobs[1].stage = "build"; });
  s.files({ "factory/history/003-two/spec.md": "x" });
  const r = await auto(s);
  assert.match(r.data.reason, /^night run over/);
  assert.deepEqual([s.board().jobs.length, s.job("002-side-job").stage], [3, "build"]);
  assert.match((await s.run("night", "report")).data.report, /## Also done\n- 002-side-job: Side job, in stage build\n/);
});

test("a follow-up of the same night fills after its triage", async () => {
  const s = await filling();
  const text = s.read("factory/backlog.md").replace("- [ ] Side job", "- [-] Side job (dropped: x)").replace("- [ ] Other – more", "- [-] Other (dropped: x)");
  s.files({ "factory/backlog.md": `${text}\n## Triage\n\n- [?] Late\n` });
  assert.match((await auto(s)).data.reason, /triage/);
  s.files({ "factory/backlog.md": text.replace("- [ ] Look", "- [ ] Late – x\n- [ ] Look") });
  assert.equal((await auto(s)).data.fill, true);
});

test("no fill job once the run ended or its slots are taken", async () => {
  const s = await filling();
  s.setBoard((b) => { b.jobs.push(job("002-x")); });
  let before = s.read("factory/board.json");
  await assert.rejects(createJob(s.repo, "Late", { night: RUN, fill: true }), { code: 3 });
  assert.equal(s.read("factory/board.json"), before);
  s.setBoard((b) => { b.jobs.pop(); });
  await s.run("night", "stop");
  before = s.read("factory/board.json");
  await assert.rejects(createJob(s.repo, "Late", { night: RUN, fill: true }), { code: 3 });
  assert.equal(s.read("factory/board.json"), before);
});

test("the watch names a fill line with two free slots, none with one", async () => {
  const s = await filling();
  const step = async () => autopilotStep(s.ctx(), s.repo, s.board(), await loadConfig(s.repo));
  assert.deepEqual(await step(), { why: "Side job can fill a free slot", run: "factory next --auto" });
  await auto(s);
  assert.equal(await step(), null);
});

/** Side job is a fill job whose start failed: it is back in the queue. */
async function queuedFill() {
  const s = await filling();
  await auto(s);
  s.setBoard((b) => { b.jobs[1].stage = "queued"; b.jobs[1].lead = null; b.queue = ["002-side-job"]; });
  return s;
}

test("a queued fill job blocks no line of the run and is tried again before a new one", async () => {
  const s = await queuedFill();
  const step = async () => autopilotStep(s.ctx(), s.repo, s.board(), await loadConfig(s.repo));
  assert.deepEqual(await step(), { why: "002-side-job is queued and can fill a free slot", run: "factory next --auto" });
  merge(s, "001-one");
  assert.equal((await step())?.why, "Two can start");
  assert.equal((await auto(s)).data.id, "003-two");
  const r = await auto(s);
  assert.deepEqual([r.data.id, r.data.started, r.data.fill, s.board().queue], ["002-side-job", true, true, []]);
});

test("a queued fill job never takes the run's last slot", async () => {
  const s = await queuedFill();
  s.setBoard((b) => { b.jobs.push(job("003-x")); });
  const before = s.read("factory/board.json");
  const r = await s.run("job", "start", "002-side-job");
  assert.equal(r.code, 3);
  assert.match(r.err, /^no free slot to fill/);
  assert.equal(s.read("factory/board.json"), before);
});

test("a fill job becomes the run's own once a line of the run comes after it", async () => {
  const s = await filling();
  await auto(s);
  s.files({ "factory/backlog.md": s.read("factory/backlog.md").replace("(cap: cap-a, after: One)", "(cap: cap-a, after: Side job)") });
  await auto(s);
  assert.equal(s.job("002-side-job").fill, undefined);
});

test("a job that waits for the human keeps its room, a parked one does not", async () => {
  const s = await filling();
  s.setBoard((b) => { b.jobs.push(job("003-x", { stage: "needs-human", waitingFor: "spec check" })); b.night.jobs.push("003-x"); });
  const none = await auto(s);
  assert.equal(none.data.started, false);
  assert.match(none.data.reason, /no line of the night run can start/);
  s.setBoard((b) => { b.jobs[1].parked = { why: "?", at: "", stage: "needs-human", waitingFor: "spec check" }; });
  assert.equal((await auto(s)).data.fill, true);
});

test("a queued fill job leaves room for a job that waits for the human too", async () => {
  const s = await queuedFill();
  s.setBoard((b) => { b.jobs.push(job("003-x", { stage: "needs-human", waitingFor: "spec check" })); });
  const before = s.read("factory/board.json");
  const r = await s.run("job", "start", "002-side-job");
  assert.equal(r.code, 3);
  assert.match(r.err, /^no free slot to fill/);
  assert.equal(s.read("factory/board.json"), before);
});
