// While a restart keeps a job paused no command wakes it: go, merge and the starts refuse, what others would tell its lead is kept, and the
// human's approve or rework ends the pause with a check of its state (src/restart.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { writeFiles } from "./helpers/git-repo.js";
import { sends, passGate } from "./helpers/job-setup.js";
import { BACK, LINE, OLD, pausedJob, pausedOpus } from "./helpers/paused.js";

/** The texts sent to the lead. @param {any} c */
const texts = (c) => sends(c).map((a) => a[2]);
/** @param {Awaited<ReturnType<typeof pausedJob>>} s */
const holdAs = (s, /** @type {string} */ why, /** @type {object} */ fields = {}) => s.edit((b) => Object.assign(b.jobs[0], { stage: "needs-human", waitingFor: why, ...fields }));
const files = (/** @type {string} */ dir) => execFileSync("sh", ["-c", 'cd "$1" && find . -type f -not -path "*/.git/*" | sort | xargs -d "\\n" sha256sum', "sh", dir], { encoding: "utf8" });
const PAUSED = "001-export is paused since the restart: the human starts it with /factory resume";

test("AC6 the commands that start work refuse a paused job, and change and send nothing", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  for (const [stage, ...args] of [["spec", "go", "001-export"], ["spec", "go", "001-export", "--self"], ["merging", "merge", "001-export"], ["build", "task", "start", "001-export", "t1-contract"],
    ["build", "task", "merge", "001-export", "t1-contract"], ["review", "agent", "start", "001-export", "approver"], ["build", "codex-off", "001-export"]]) {
    s.edit((b) => { b.jobs[0].stage = stage; });
    const before = files(s.home) + files(s.repo);
    const r = await s.run(args);
    assert.equal(r.code, 3, args.join(" "));
    assert.ok(r.err.includes(PAUSED), `${args.join(" ")}: ${r.err}`);
    assert.equal(files(s.home) + files(s.repo), before, args.join(" "));
    assert.deepEqual([...s.calls(r.c, "send"), ...s.calls(r.c, "run"), ...s.calls(r.c, "kill")], [], args.join(" "));
  }
});
test("AC6 night start refuses while a job is paused, and names it", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  const before = s.board();
  const r = await s.run(["night", "start", "all", "--anyway", "go"]);
  assert.equal(r.code, 3);
  assert.match(r.err, /1 job is paused since the restart: 001-export – the human starts it first with \/factory resume/);
  assert.deepEqual(s.board(), before);
  assert.deepEqual(sends(r.c), []);
});
const QUESTION = { id: "q7", job: "001-export", from: "lead-mr001", text: "Blue?", options: [], links: [], asked: "", answer: null, answeredAt: null, delivered: null };
test("AC7 an answer to a paused job is kept and goes out with its start", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  s.edit((b) => { b.questions = [QUESTION]; });
  const r = await s.run(["answer", "q7", "yes"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /q7: yes \(not delivered\)\nwarning: 001-export is paused since the restart: its lead gets this when the job goes on/);
  assert.deepEqual(sends(r.c), []);
  assert.deepEqual([s.board().questions[0].answer, s.board().questions[0].delivered, s.job().heldMessages], ["yes", false, undefined]);
  assert.deepEqual(texts((await s.run(["job", "start", "001-export"])).c), [`${LINE} Meanwhile: answer to q7: yes`]);
});
test("an answer for a job that waits for the human is kept too, and goes out once, with the approval", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  holdAs(s, "spec check");
  s.edit((b) => { b.questions = [QUESTION]; });
  assert.deepEqual(sends((await s.run(["answer", "q7", "yes"])).c), []);
  assert.deepEqual(texts((await s.run(["approve", "001-export"])).c), [`${LINE} Meanwhile: answer to q7: yes Then: go`]);
  assert.equal(s.board().questions[0].delivered, true);
});
test("AC8 approve and rework end the pause: their message starts with the state check, the next one does not", async () => {
  const note = "factory/jobs/001-export/rework-1.md";
  const findings = "# Findings\n\n### F1 [security] a\nDecision: drop\n";
  for (const [why, args, text] of /** @type {[string, string[], RegExp][]} */ ([
    ["spec check", ["approve", "001-export"], /^go$/],
    ["design check", ["approve", "001-export", "--design", "none"], /^go/],
    ["findings check", ["approve", "001-export"], /^go$/],
    ["manual check", ["approve", "001-export"], /^rebase onto main and rerun what changed$/],
    ["spec check", ["rework", "001-export", note], /^go – .*rework-1\.md/],
    ["spec check", ["rework", "001-export", note, "--again"], /^spec again – apply JOB\/rework-1\.md$/],
    ["design check", ["rework", "001-export", note, "--design", "none"], /^go/],
    ["findings check", ["rework", "001-export", note], /^audit again – details in JOB\/rework-1\.md$/],
    ["escalate", ["rework", "001-export", note], /^rework – details in JOB\/rework-1\.md$/]])) {
    const s = await pausedJob({ agent: "claude-code" });
    writeFiles(s.repo, { [note]: "x\n", "factory/jobs/001-export/findings.md": findings });
    holdAs(s, why, why === "findings check" ? { review: ["src"] } : {});
    const label = `${why}: ${args.join(" ")}`;
    const r = await s.run(args);
    assert.equal(r.code, 0, `${label}: ${r.err}`);
    const [first, ...more] = texts(r.c);
    assert.deepEqual(more, [], label);
    assert.ok(first.startsWith(`${LINE} Then: `), `${label}: ${first}`);
    assert.match(first.slice(`${LINE} Then: `.length), text, label);
    assert.deepEqual([s.job().herdrRun, "stateCheck" in s.job()], ["now", false], label);
    // The next message is as always.
    s.edit((b) => { b.questions = [QUESTION]; });
    assert.deepEqual(texts((await s.run(["answer", "q7", "yes"])).c), ["answer to q7 from the human: yes"], label);
  }
});
test("AC8 a job without the field is known by its lead.json, also when it holds a report", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  holdAs(s, "spec check", { herdrRun: undefined });
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "spec", updated: "2026-12-10T10:00:00Z", pendingReport: { text: "spec ready", to: null, since: "", tries: 1, error: "x" } }) });
  assert.deepEqual(texts((await s.run(["approve", "001-export"])).c), [`${LINE} Then: go`]);
  assert.equal(s.job().herdrRun, "now");
});
test("AC8 the state check stays open until a message arrived", async () => {
  const s = await pausedJob({ agent: "claude-code", send: { started: false, turn: 1 } });
  holdAs(s, "spec check");
  const r = await s.run(["approve", "001-export"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /warning: .*did not start working/);
  assert.deepEqual([s.job().herdrRun, s.job().stateCheck], ["now", true]);
});
test("nothing is typed into a lead that came back as a shell; its new lead gets the text", async () => {
  const s = await pausedJob({ agent: "bash" });
  holdAs(s, "spec check");
  const r = await s.run(["approve", "001-export"]);
  assert.equal(r.code, 0);
  assert.deepEqual(sends(r.c), []);
  assert.match(r.out, /warning: lead-mr001 is only a shell since the restart: factory job start 001-export starts a new lead, it gets this text/);
  const started = await s.run(["job", "start", "001-export"]);
  assert.equal(started.code, 0, started.err);
  assert.ok(s.calls(started.c, "run")[0].at(-1).includes(`${LINE} Meanwhile: go.`));
  assert.deepEqual(["stateCheck" in s.job(), "heldMessages" in s.job()], [false, false]);
});
/** Three more jobs of this herdr run beside the paused one. @param {any} b */
const others = (b) => b.jobs.push(...["002-a", "003-b"].map((id) => ({ ...b.jobs[0], id, feature: id.slice(4), branch: `factory/${id}`, lead: `lead-mr${id.slice(0, 3)}`, herdrRun: "now", waitingFor: null })));
test("the merge queue passes a paused job; one that was merging keeps its place", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  s.edit((b) => { others(b); b.jobs[0].stage = "merge-queue"; b.mergeQueue = ["001-export"]; b.jobs[1].stage = "review"; b.jobs[2].stage = "review"; });
  for (const id of ["002-a", "003-b"]) passGate(s, id);
  const r = await s.run(["approve", "002-a"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(sends(r.c), [["send", "lead-mr002", "rebase onto main and rerun what changed"]]);
  assert.deepEqual(s.board().jobs.map((/** @type {any} */ j) => j.stage), ["merge-queue", "merging", "review"]);
  s.edit((b) => { b.jobs[0].stage = "merging"; b.jobs[1].stage = "build"; });
  const held = await s.run(["approve", "003-b"]);
  assert.deepEqual(sends(held.c), []);
  assert.equal(s.board().jobs[2].stage, "merge-queue");
});
test("a job that is held wakes no paused one that waited for it: its go is kept", async () => {
  const s = await pausedJob({ agent: "claude-code" });
  s.edit((b) => { others(b); Object.assign(b.jobs[0], { stage: "waiting", waitingFor: "002-a" }); b.jobs[1].stage = "build"; });
  const r = await s.run(["hold", "002-a", "manual check"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(sends(r.c), []);
  assert.match(r.out, /001-export is paused since the restart: its lead gets this when the job goes on: go$/m);
  assert.deepEqual([s.job().stage, s.job().heldMessages, s.job().herdrRun], ["plan", ["go"], OLD.id]);
  assert.deepEqual(texts((await s.run(["job", "start", "001-export"])).c), [`${LINE} Meanwhile: go`]);
});
test("AC2 approve, rework and answer start such a lead again with its subagents' models", async () => {
  const note = "factory/jobs/001-export/rework-1.md";
  for (const [args, text] of /** @type {[string[], string][]} */ ([[["approve", "001-export"], "go"], [["rework", "001-export", note], "go – apply JOB/rework-1.md"],
    [["answer", "q7", "yes"], "answer to q7 from the human: yes"]])) {
    const s = await pausedOpus();
    writeFiles(s.repo, { [note]: "x\n" });
    holdAs(s, "spec check");
    // An answer reaches the lead only once the human let the job go on: here that message did not arrive.
    if (args[0] === "answer") s.edit((b) => { b.questions = [QUESTION]; Object.assign(b.jobs[0], { stage: "build", waitingFor: null, herdrRun: "now", stateCheck: true }); });
    const r = await s.run(args);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual([sends(r.c), s.calls(r.c, "kill")], [[], [["kill", "tl"]]], args[0]);
    const argv = s.calls(r.c, "run")[0];
    assert.ok(argv.includes("--agents"));
    assert.deepEqual(argv.slice(-3), ["--resume", BACK.at(-1), `${LINE} Then: ${text}`]);
    assert.deepEqual(["stateCheck" in s.job(), s.job().herdrRun], [false, "now"]);
    if (args[0] === "answer") assert.equal(s.board().questions[0].delivered, true);
  }
});
test("AC3 approve whose lead does not start again keeps the text for factory job start", async () => {
  const s = await pausedOpus();
  holdAs(s, "spec check");
  const kill = () => { s.live.length = 0; return { code: 0, stdout: "{}", stderr: "" }; };
  const r = await s.run(["approve", "001-export"], { responses: { hc: { ls: () => ({ code: 0, stdout: JSON.stringify({ terminals: s.live }), stderr: "" }), kill, run: { code: 1, stdout: "", stderr: "no pty" } } } });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /warning: lead-mr001 did not start again \(hc run lead-mr001 failed: no pty\): run factory job start 001-export, the lead gets this then: go$/m);
  const started = await s.run(["job", "start", "001-export"]);
  assert.equal(started.code, 0, started.err);
  assert.ok(s.calls(started.c, "run")[0].at(-1).includes(`${LINE} Meanwhile: go.`));
});
test("AC3 a lead that could not be ended is still there: factory job start tries again", async () => {
  const s = await pausedOpus();
  holdAs(s, "spec check");
  const r = await s.run(["approve", "001-export"], { responses: { hc: { ls: () => ({ code: 0, stdout: JSON.stringify({ terminals: s.live }), stderr: "" }), kill: { code: 1, stdout: "", stderr: "busy" } } } });
  assert.match(r.out, /warning: lead-mr001 did not start again \(lead-mr001 .*hc kill failed \(busy\)/);
  const started = await s.run(["job", "start", "001-export"]);
  assert.equal(started.code, 0, started.err);
  assert.deepEqual(s.calls(started.c, "run")[0].slice(-1), [`${LINE} Meanwhile: go`]);
});
