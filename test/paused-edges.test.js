// The edges of a pause after a restart: what the manager, a developer or the watch could do to a paused job without the human, and what
// arrives while a job is being started again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { stallStep } from "../src/stall.js";
import { hcRunOutput } from "./helpers/fixtures.js";
import { writeFiles } from "./helpers/git-repo.js";
import { PLAN, lastJson, sends } from "./helpers/job-setup.js";
import { LINE, ok, pausedJob } from "./helpers/paused.js";

const GO = "go – 000-x is merged";
const texts = (/** @type {any} */ c) => sends(c).map((/** @type {any} */ a) => a[2]);
/** @param {Awaited<ReturnType<typeof pausedJob>>} s @param {string} agent */
const report = (s, agent) => { const f = join(s.jobDir, `status/${agent}.json`); return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")).pendingReport : undefined; };
/** The job waits in a check inside a night run. @param {any} b */
const night = (b) => {
  Object.assign(b.jobs[0], { stage: "needs-human", waitingFor: "manual check", night: "2026-12-10" });
  b.night = { run: "2026-12-10", cap: null, titles: [], decide: true, jobs: ["001-export"], started: "2026-12-10T07:00:00Z", until: "2026-12-11T07:00:00Z", ended: null, why: null,
    autoBefore: { on: false, left: null }, linesBefore: [], accepted: null, decisions: [], reported: false };
};

test("the gate's own approve does not end a pause: only the human's word does", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  s.edit((b) => { b.jobs[0].stage = "review"; });
  const before = s.board();
  const r = await s.run(["approve", "001-export"]);
  assert.equal(r.code, 3, r.out);
  assert.match(r.err, /001-export is paused since the restart: the human starts it with \/factory resume/);
  assert.deepEqual([texts(r.c), s.board()], [[], before]);
});
test("at night nobody decides for the human about a job from before the restart; their own answer goes through", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  s.edit(night);
  writeFiles(s.repo, { "factory/jobs/001-export/rework-1.md": "x\n" });
  const before = s.board();
  for (const args of [["approve", "001-export"], ["rework", "001-export", "factory/jobs/001-export/rework-1.md"]]) {
    const r = await s.run([...args, "--night", "CAP-AC3"]);
    assert.equal(r.code, 3, r.out);
    assert.match(r.err, /001-export is from before the restart: only the human decides about it now/);
    assert.deepEqual([texts(r.c), s.board()], [[], before]);
  }
  assert.equal((await s.run(["approve", "001-export", "--human"])).code, 0);
});
test("what comes to the board while the lead is told goes out right after it", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  let first = true;
  const send = () => { if (first) { first = false; s.edit((b) => { b.jobs[0].heldMessages = [GO]; }); } return ok(JSON.stringify({ started: true })); };
  const r = await s.run(["job", "start", "001-export"], { responses: { hc: { ls: () => ok(JSON.stringify({ terminals: s.live })), send } } });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(texts(r.c), [LINE, GO]);
  assert.deepEqual(["heldMessages" in s.job(), "stateCheck" in s.job()], [false, false]);
});
test("the same while a new lead starts; one that does not arrive waits on the board", async () => {
  for (const started of [true, false]) {
    const s = await pausedJob({ agent: "bash" });
    const run = (/** @type {string[]} */ args) => {
      if (args.includes("lead-mr001")) s.edit((b) => { b.jobs[0].heldMessages = [GO]; });
      return ok(hcRunOutput(args[args.indexOf("--name") + 1]));
    };
    const r = await s.run(["job", "start", "001-export"], { responses: { hc: { ls: () => ok(JSON.stringify({ terminals: s.live })), kill: () => { s.live.length = 0; return ok(); }, run,
      send: () => ok(JSON.stringify(started ? { started } : { started, turn: 1 })) } } });
    assert.equal(r.code, 0, r.err);
    assert.equal(texts(r.c)[0], GO);
    assert.deepEqual([s.job().heldMessages, s.job().stateCheck], started ? [undefined, undefined] : [[GO], true]);
  }
});
test("a developer's report wakes no paused lead and is typed into no shell: it waits for the lead", async () => {
  for (const [agent, herdrRun, why] of [["claude-code", "old", /001-export is paused since the restart/], ["bash", "now", /lead-mr001 is only a shell/]]) {
    const s = await pausedJob({ agent: String(agent) });
    s.edit((b) => { b.jobs[0].herdrRun = herdrRun; });
    writeFiles(s.jobDir, { "plan.md": PLAN });
    const r = await s.run(["report", "001-export", "--task", "t1-contract", "t1-contract", "done"]);
    assert.equal(r.code, 3, r.out);
    assert.match(r.err, /** @type {RegExp} */ (why));
    assert.match(r.err, /it stays in status\/developer-t1-contract\.json \(pendingReport\).*end your turn/);
    assert.deepEqual(texts(r.c), []);
    assert.equal(report(s, "developer-t1-contract")?.text, "t1-contract done");
  }
});
test("hold keeps the mark of a job of an older factory, although it writes lead.json", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  s.edit((b) => { delete b.jobs[0].herdrRun; });
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "spec", updated: "2026-12-10T10:00:00Z", pendingReport: { text: "spec ready", to: null, since: "", tries: 1, error: "x" } }) });
  assert.equal((await s.run(["hold", "001-export", "spec check"])).code, 0);
  assert.deepEqual(texts((await s.run(["approve", "001-export"])).c), [`${LINE} Then: go`]);
});
test("a job of an older factory stays paused when an agent writes its status, and when lead.json is broken", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  const old = JSON.stringify({ stage: "build", updated: "2026-12-10T10:00:00Z" });
  const paused = async () => lastJson((await s.run(["status", "--json"])).c).jobs[0].paused === true;
  for (const args of [["status", "set", "001-export", "lead", "doing=x"], ["report", "001-export", "APPROVE"]]) {
    s.edit((b) => { delete b.jobs[0].herdrRun; b.managerAddress = null; });
    writeFiles(s.jobDir, { "status/lead.json": old });
    assert.equal(await paused(), true);
    await s.run(args);
    assert.equal(await paused(), true, args.join(" "));
  }
  s.edit((b) => { delete b.jobs[0].herdrRun; });
  writeFiles(s.jobDir, { "status/lead.json": old.slice(0, 20) });
  assert.equal(await paused(), true);
  rmSync(join(s.jobDir, "status/lead.json"));
  assert.equal(await paused(), false);
});
test("factory status and the band: a lead that is only a shell does not run, a paused job does not work, its kept answer is no failed one", async () => {
  const s = await pausedJob({ agent: "bash" });
  s.edit((b) => { b.managerAddress = "t1"; b.questions = [{ id: "q7", job: "001-export", from: "lead-mr001", text: "?", options: [], links: [], since: "2026-12-10T09:00:00Z", answer: "yes", answeredAt: "2026-12-10T11:30:00Z", delivered: false }]; });
  const status = lastJson((await s.run(["status", "--json"])).c);
  assert.deepEqual([status.jobs[0].lead.live, status.undelivered], [false, []]);
  const band = lastJson((await s.run(["band", "--json"], { env: { HC_TERMINAL_ID: "t1" } })).c);
  assert.equal(band.now, "001-export is paused since the restart.");
  assert.deepEqual(band.undelivered, []);
});

/** A job as the watch sees it. @param {object} o @returns {any} */
const seen = (o) => ({ id: "002-now", stage: "build", waitingFor: null, lead: "done", leadName: "lead-mr002", working: false, updated: 1, turns: 1, asked: false, blocked: [], pendingReport: null, mainBranch: "main", ...o });
/** The line after 20 quiet minutes. @param {any} job @param {boolean} [merging] */
const lineOf = (job, merging) => { const { state } = stallStep(new Map(), [job], 0, merging); return stallStep(state, [job], 20 * 60_000, merging).lines[0]?.text ?? null; };
test("a job behind a paused merging one is not stalled", () => {
  assert.match(lineOf(seen({ stage: "merge-queue" })), /it is in the merge queue and nobody acts/);
  assert.equal(lineOf(seen({ stage: "merge-queue" }), true), null);
});
test("the watch names factory job start for a lead that did not get the restart line: hc send would pass by its models and what waits", () => {
  assert.match(lineOf(seen({ stateCheck: true })), /the lead did not get the message after the restart.*Run: factory job start 002-now$/);
  assert.match(lineOf(seen({ stateCheck: true, lead: "not running" })), /the lead is not running.*factory job start 002-now/);
});
