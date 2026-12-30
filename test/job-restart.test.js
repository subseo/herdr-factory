// factory job start after a restart: a paused job goes on, with a check of its state first (src/restart.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { writeFiles } from "./helpers/git-repo.js";
import { lastJson, patchJob, sends } from "./helpers/job-setup.js";
import { BACK, LINE, ok, pausedJob, pausedOpus } from "./helpers/paused.js";
import { DEEPSEEK, GPT, writePresets, writeSettingsFile } from "./helpers/presets.js";

test("the first start of a job stores the herdr run, and takes an old one away when it is not known", async () => {
  const s = await pausedJob();
  assert.equal(await main(["job", "start", "001-export"], s.ctx()), 0);
  assert.equal(s.job().herdrRun, "now");
  assert.equal(await main(["job", "start", "001-export"], s.ctx({ herdrRun: null })), 0);
  assert.equal("herdrRun" in s.job(), false);
});
test("AC10 a paused job whose lead lives: the lead gets the restart line, and the pause ends", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  const c = s.ctx();
  assert.equal(await main(["job", "start", "001-export"], c), 0, c.errors.join());
  assert.deepEqual(sends(c), [["send", "lead-mr001", LINE]]);
  assert.equal(s.job().herdrRun, "now");
  assert.equal(s.job().stage, "build");
  assert.match(c.output.join("\n"), /^001-export goes on: its lead checks its state first/);
  // The watch reports a stalled job again.
  assert.deepEqual(s.calls(c, "run").map((/** @type {string[]} */ a) => a[a.indexOf("--name") + 1]), ["watch-mr"]);
  // It is a running job now.
  const again = s.ctx();
  assert.equal(await main(["job", "start", "001-export"], again), 3);
  assert.match(again.errors.join(), /already running/);
});
test("AC10 what waited for the lead goes out with the line", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  s.edit((b) => {
    b.jobs[0].heldMessages = ["go – 000-x is merged"];
    b.questions = [{ id: "q7", job: "001-export", from: "lead-mr001", text: "Blue?", options: [], links: [], asked: "", answer: "yes", answeredAt: "", delivered: false }];
  });
  const c = s.ctx();
  assert.equal(await main(["job", "start", "001-export"], c), 0);
  assert.deepEqual(sends(c), [["send", "lead-mr001", `${LINE} Meanwhile: go – 000-x is merged; answer to q7: yes`]]);
  assert.equal("heldMessages" in s.job(), false);
  assert.equal(s.board().questions[0].delivered, true);
});
test("AC10 a message that does not arrive leaves the job paused, with everything that waits", async () => {
  const s = await pausedJob({ agent: "claude-code", send: { started: false, turn: 1 } });
  s.edit((b) => { b.jobs[0].heldMessages = ["go"]; });
  const before = s.board();
  const c = s.ctx();
  assert.equal(await main(["job", "start", "001-export"], c), 3);
  assert.match(c.errors.join("\n"), /001-export is still paused: hc send lead-mr001: .*did not start working/);
  assert.deepEqual(s.board(), before);
});
test("AC10 a lead that came back as a plain shell is ended, and a new one starts with the line; nothing is typed into the shell", async () => {
  const s = await pausedJob({ agent: "bash" });
  s.edit((b) => { b.jobs[0].heldMessages = ["go"]; });
  const c = s.ctx();
  assert.equal(await main(["job", "start", "001-export", "--json"], c), 0, c.errors.join());
  assert.deepEqual(s.calls(c, "kill"), [["kill", "tl"]]);
  assert.deepEqual(sends(c), []);
  const argv = s.calls(c, "run")[0];
  assert.ok(argv.includes("lead-mr001"));
  assert.ok(argv.at(-1).includes(`${LINE} Meanwhile: go`), argv.at(-1));
  assert.equal(lastJson(c).resumed, true);
  assert.deepEqual([s.job().herdrRun, "heldMessages" in s.job()], ["now", false]);
});
test("a shell that does not end stops the start, and the job stays paused", async () => {
  const s = await pausedJob({ agent: "zsh" });
  const c = s.ctx({ responses: { hc: { ls: () => ok(JSON.stringify({ terminals: s.live })), kill: () => ok() } } });
  assert.equal(await main(["job", "start", "001-export"], c), 1);
  assert.match(c.errors.join(), /lead-mr001 is only a shell and does not end: end its terminal, then run the command again/);
  assert.equal(s.job().herdrRun, "old");
});
test("a job that is not paused gets a new lead for its shell too, without the restart line", async () => {
  const s = await pausedJob({ agent: "bash" });
  s.edit((b) => { b.jobs[0].herdrRun = "now"; });
  const c = s.ctx();
  assert.equal(await main(["job", "start", "001-export"], c), 0);
  assert.ok(!s.calls(c, "run")[0].at(-1).includes("restart:"));
});
test("AC10 only the manager starts a paused job", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  const before = s.board();
  const c = s.ctx({ env: { HC_TERMINAL_ID: "tl" } });
  assert.equal(await main(["job", "start", "001-export"], c), 3);
  assert.match(c.errors.join(), /factory job start is for the manager/);
  assert.deepEqual(sends(c), []);
  assert.deepEqual(s.board(), before);
});
test("a paused job starts at the limit of running jobs: it holds its slot already", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  writeFiles(s.repo, { "factory/project.json": JSON.stringify({ version: 1, maxParallel: 1, components: {} }) });
  assert.equal(await main(["job", "start", "001-export"], s.ctx()), 0);
});
test("a job that waits for the human keeps its live lead; one without a lead gets a new one that checks first", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  s.edit((b) => { b.jobs[0].stage = "needs-human"; });
  const c = s.ctx();
  assert.equal(await main(["job", "start", "001-export"], c), 3);
  assert.deepEqual(sends(c), []);
  s.live.length = 0;
  const gone = s.ctx();
  assert.equal(await main(["job", "start", "001-export"], gone), 0);
  assert.ok(s.calls(gone, "run")[0].at(-1).includes(LINE));
});
test("a started job goes back into the merge queue's order", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  s.edit((b) => { b.jobs[0].stage = "merge-queue"; b.mergeQueue = ["001-export"]; });
  const c = s.ctx();
  assert.equal(await main(["job", "start", "001-export"], c), 0);
  assert.equal(s.job().stage, "merging");
  assert.deepEqual(sends(c).map((a) => a[2]), [LINE, "rebase onto main and rerun what changed"]);
});
test("AC9 status --for resume lists paused jobs and those whose lead is only a shell, with what was cut off", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  appendFileSync(join(s.jobWt, "src/types.ts"), "b\n");
  writeFiles(s.jobDir, { "check-3.log": "$ x\n" });
  const list = async (/** @type {object} */ over = {}) => { const c = s.ctx(over); assert.equal(await main(["status", "--for", "resume", "--json"], c), 0); return lastJson(c).candidates; };
  assert.deepEqual(await list(), [{ id: "001-export", feature: "export", stage: "build", waitingFor: null, type: null, size: null, paused: true, cutOff: ["check-3"], changed: 1 }]);
  const text = s.ctx();
  await main(["status", "--for", "resume"], text);
  assert.equal(text.output.join("\n"), "001-export  build  paused since the restart  cut off: check-3  1 changed file  – export");
  s.edit((b) => { b.jobs[0].herdrRun = "now"; });
  assert.deepEqual(await list(), []);
  s.live[0].agent = "bash";
  assert.deepEqual((await list()).map((/** @type {any} */ j) => [j.id, j.paused]), [["001-export", false]]);
});
test("factory task start ends a developer's shell and starts it anew", async () => {
  const s = await pausedJob();
  s.edit((b) => { b.jobs[0].herdrRun = "now"; });
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], s.ctx()), 0);
  s.live.push({ address: "td", name: "dev-mr001-t1-contract", cwd: s.taskWt("t1-contract"), agent: "bash", state: "live" });
  const c = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], c), 0, c.errors.join());
  assert.deepEqual(s.calls(c, "kill"), [["kill", "td"]]);
  assert.ok(s.calls(c, "run")[0].at(-1).includes("Continue: first run factory job state 001-export --task t1-contract and follow it. Read your task report"));
});
const after = (/** @type {string[]} */ argv, /** @type {string} */ flag) => argv[argv.indexOf(flag) + 1];

test("AC1 a lead that came back without its subagents' models is started again in the same session with them", async () => {
  const s = await pausedOpus();
  s.edit((b) => { b.jobs[0].heldMessages = ["go"]; });
  const c = s.ctx(), { space } = s.job();
  assert.equal(await main(["job", "start", "001-export", "--json"], c), 0, c.errors.join());
  assert.deepEqual([s.calls(c, "kill"), sends(c)], [[["kill", "tl"]], []]);
  const argv = s.calls(c, "run")[0];
  assert.equal(after(argv, "--name"), "lead-mr001");
  assert.equal(after(argv, "--cwd"), s.jobWt);
  assert.ok(argv.includes(`herdr.space=${space}`) && argv.includes("--keep") && argv.includes("--outlive-parent"));
  assert.equal(JSON.parse(after(argv, "--agents"))["factory-code-reviewer"].model, "opus");
  assert.deepEqual(argv.slice(-3), ["--resume", BACK.at(-1), `${LINE} Meanwhile: go`]);
  assert.deepEqual([s.job().herdrRun, "heldMessages" in s.job(), s.job().space, lastJson(c).lead], ["now", false, space, "lead-mr001"]);
});
test("AC3 without a readable session a new lead starts, with the whole first message", async () => {
  for (const claudeArgs of /** @type {Record<string, string[]>[]} */ ([{}, { tl: BACK.slice(0, -2) }, { tl: [...BACK.slice(0, -1), "--print"] }])) {
    const s = await pausedOpus({ claudeArgs }), c = s.ctx();
    assert.equal(await main(["job", "start", "001-export"], c), 0, c.errors.join());
    const argv = s.calls(c, "run")[0];
    assert.ok(argv.includes("--agents") && !argv.includes("--resume"));
    assert.match(argv.at(-1), /^Job 001-export\. REPO=.* Resume this job from its files\. restart: all terminals ended\..* then run the feature loop\.$/);
  }
});
test("AC3 a start that fails leaves the job paused, with the reason; the next one starts a new lead", async () => {
  const s = await pausedOpus();
  const kill = (/** @type {string[]} */ a) => { s.live.length = 0; return ok(a[0] && "{}"); };
  const c = s.ctx({ responses: { hc: { ls: () => ok(JSON.stringify({ terminals: s.live })), kill, run: { code: 1, stdout: "", stderr: "no pty" } } } });
  assert.equal(await main(["job", "start", "001-export"], c), 1);
  assert.match(c.errors.join(), /hc run lead-mr001 failed: no pty/);
  assert.equal(s.job().herdrRun, "old");
  assert.equal(await main(["job", "start", "001-export"], s.ctx()), 0);
  assert.equal(s.job().herdrRun, "now");
});
test("AC3 a lead that has the models, a preset that names none for subagents, Codex and pi: sent as ever", async () => {
  /** @type {[string, (s: any) => void, Record<string, string[]>?][]} */
  const cases = [["has them", () => {}, { tl: [...BACK, "--agents", "{}"] }], ["no preset", (s) => patchJob(s, (j) => { delete j.preset; })],
    ["lead only", (s) => writePresets(s.home, { presets: { Review: { harness: "claude", models: { lead: "opus", developer: "opus" } } } })],
    ["Codex", (s) => { writePresets(s.home, GPT); patchJob(s, (j) => { j.preset = "GPT"; }); }],
    ["pi", (s) => { writePresets(s.home, DEEPSEEK); writeSettingsFile(s.home, { pi: true }); patchJob(s, (j) => { j.preset = "DeepSeek"; }); }]];
  for (const [name, change, claudeArgs] of cases) {
    const s = await pausedOpus(claudeArgs ? { claudeArgs } : {});
    change(s);
    const c = s.ctx();
    assert.equal(await main(["job", "start", "001-export"], c), 0, `${name}: ${c.errors.join()}`);
    assert.deepEqual([sends(c), s.calls(c, "kill")], [[["send", "lead-mr001", LINE]], []], name);
  }
});
test("AC1 a lead that works right now is never ended: it gets the text, and the human a warning", async () => {
  const s = await pausedOpus();
  s.live[0].status = "working";
  const c = s.ctx();
  assert.equal(await main(["job", "start", "001-export"], c), 0);
  assert.deepEqual([sends(c), s.calls(c, "kill")], [[["send", "lead-mr001", LINE]], []]);
  assert.match(c.output.join("\n"), /lead-mr001 works right now, so its subagents keep other models than preset "Review" names: when it is idle, end its terminal \(hc kill tl\), then run factory job start 001-export/);
});

test("only the manager lets a job go on whose lead did not hear it yet: that may end its terminal", async () => {
  const s = await pausedOpus();
  s.edit((b) => { Object.assign(b.jobs[0], { herdrRun: "now", stateCheck: true }); });
  const before = s.board(), c = s.ctx({ env: { HC_TERMINAL_ID: "tl" } });
  assert.equal(await main(["job", "start", "001-export"], c), 3);
  assert.match(c.errors.join(), /factory job start is for the manager/);
  assert.deepEqual([s.calls(c, "kill"), sends(c), s.board()], [[], [], before]);
  assert.equal(await main(["job", "start", "001-export"], s.ctx()), 0);
});
test("a lead with an open dialog is not ended, and neither is one that began to work just before", async () => {
  const s = await pausedOpus();
  s.live[0].status = "blocked";
  const c = s.ctx();
  assert.equal(await main(["job", "start", "001-export"], c), 0);
  assert.deepEqual([sends(c).length, s.calls(c, "kill")], [1, []]);
  assert.match(c.output.join("\n"), /lead-mr001 shows a dialog, so its subagents keep other models/);

  const late = await pausedOpus();
  let looks = 0;
  const d = late.ctx({ responses: { hc: { ls: () => { looks++; return ok(JSON.stringify({ terminals: [{ ...late.live[0], status: looks > 2 ? "working" : "idle" }] })); }, kill: () => ok() } } });
  assert.equal(await main(["job", "start", "001-export"], d), 3);
  assert.match(d.errors.join(), /lead-mr001 just began to work: run the command again when it is idle/);
  assert.deepEqual([late.calls(d, "kill"), late.job().herdrRun], [[], "old"]);
});
