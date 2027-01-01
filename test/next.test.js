import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { makeRepo, writeFiles } from "./helpers/git-repo.js";
import { hcRunOutput } from "./helpers/fixtures.js";
import { lastJson, setManager } from "./helpers/job-setup.js";

const BACKLOG = "# Backlog\n\nIntro text.\n\n- [x] old → 001-old\n- [ ] Export as CSV\n- [ ] Dark mode\n";

/** @param {{maxParallel?: number, backlog?: string}} [opts] */
async function setup({ maxParallel = 2, backlog = BACKLOG } = {}) {
  const config = { version: 1, maxParallel, components: { app: { paths: ["**"], test: "true" } } };
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify(config), "factory/backlog.md": backlog });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  setManager(repo);
  const ctx = (/** @type {() => void} */ onRun = () => {}) => fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" },
    responses: { hc: { run: (args) => (onRun(), { code: 0, stdout: hcRunOutput(args[args.indexOf("--name") + 1]), stderr: "" }),
      ls: { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" } } } });
  const board = () => JSON.parse(readFileSync(join(repo, "factory/board.json"), "utf8"));
  const backlogText = () => readFileSync(join(repo, "factory/backlog.md"), "utf8");
  /** @param {(string|{onRun: () => void})[]} words the last one may say what happens when a terminal starts */
  const run = async (...words) => {
    const last = words.at(-1), args = words.filter((w) => typeof w === "string");
    const c = ctx(typeof last === "object" ? last.onRun : undefined); const code = await main([...args, "--json"], c); return { code, data: lastJson(c), c }; };
  /** @param {string[]} args */
  const runText = async (...args) => { const c = ctx(); const code = await main(args, c); return { code, text: c.output.join("\n") }; };
  return { repo, board, backlogText, run, runText };
}

test("next turns the first open backlog line into a started job and marks it", async () => {
  const { board, backlogText, run } = await setup();
  const r = await run("next");
  assert.equal(r.code, 0);
  assert.equal(r.data.id, "001-export-as-csv");
  assert.equal(r.data.started, true);
  assert.equal(board().jobs[0].feature, "Export as CSV");
  assert.equal(board().jobs[0].stage, "spec");
  assert.equal(backlogText(), "# Backlog\n\nIntro text.\n\n- [x] old → 001-old\n- [x] Export as CSV → 001-export-as-csv\n- [ ] Dark mode\n");
});

test("next without a free slot queues the job and still marks the line", async () => {
  const { board, backlogText, run } = await setup({ maxParallel: 1 });
  await run("next");
  const r = await run("next");
  assert.equal(r.code, 0);
  assert.equal(r.data.started, false);
  assert.deepEqual(board().queue, ["002-dark-mode"]);
  assert.match(backlogText(), /- \[x\] Dark mode → 002-dark-mode\n$/);
});

test("next with an empty backlog exits 3 and creates no job", async () => {
  const { run } = await setup({ backlog: "# Backlog\n\n- [x] done → 001-done\n" });
  const r = await run("next");
  assert.equal(r.code, 3);
  assert.match(r.data.error, /backlog\.md has no open line/);
  assert.equal((await run("status")).data.jobs.length, 0);
});

test("auto on/off switches the autopilot in the board, with an optional job budget", async () => {
  const { board, run } = await setup();
  assert.deepEqual((await run("auto")).data, { on: false, left: null, mode: "manual" });
  assert.deepEqual((await run("auto", "on", "--jobs", "2")).data, { on: true, left: 2, mode: "standard" });
  assert.deepEqual(board().auto, { on: true, left: 2, mode: "standard" });
  assert.deepEqual((await run("auto", "off")).data, { on: false, left: null, mode: "manual" });
  assert.deepEqual((await run("auto", "on")).data, { on: true, left: null, mode: "standard" });
  assert.equal((await run("auto", "on", "--jobs", "0")).code, 2);
  assert.equal((await run("auto", "maybe")).code, 2);
});

test("auto supervised and standard name the mode; on keeps the last one; only the manager switches it", async () => {
  const { board, repo, run, runText } = await setup();
  assert.deepEqual((await run("auto", "supervised", "--jobs", "3")).data, { on: true, left: 3, mode: "supervised" });
  assert.equal((await runText("auto")).text, "autopilot on, supervised (3 jobs left)");
  await run("auto", "off");
  assert.deepEqual(board().auto, { on: false, left: null, mode: "supervised" });
  assert.equal((await run("auto", "on")).data.mode, "supervised");
  await run("next", "--auto");
  assert.equal((await run("auto", "standard")).data.mode, "standard");
  await run("next", "--auto");
  assert.deepEqual(board().jobs.map((/** @type {any} */ j) => j.mode), ["supervised", "standard"]);
  assert.equal((await run("auto", "off", "--jobs", "2")).code, 2);
  const agent = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" } });
  assert.equal(await main(["auto", "supervised"], agent), 3);
  assert.match(agent.errors.join(""), /factory auto is for the manager/);
  assert.equal(await main(["auto"], agent), 0, "anybody may look");
});

test("a job started by hand with the autopilot off is manual; a looser mode at the start takes nothing away", async () => {
  const { board, repo, run } = await setup({ maxParallel: 1 });
  await run("auto", "standard");
  await run("next", "--auto");
  await run("auto", "off");
  await run("job", "new", "by hand");
  const b = board();
  assert.equal(b.jobs[1].mode, undefined);
  await run("config", "--max-parallel", "2");
  await run("job", "start", "002-by-hand");
  assert.equal(board().jobs[1].mode, "manual");
  await run("job", "new", "strict");
  const c = board();
  c.jobs[2].mode = "standard";
  writeFiles(repo, { "factory/board.json": JSON.stringify(c) });
  await run("config", "--max-parallel", "3");
  await run("job", "start", "003-strict");
  assert.equal(board().jobs[2].mode, "standard");
});

test("status shows the autopilot", async () => {
  const { run } = await setup();
  await run("auto", "on", "--jobs", "3");
  assert.deepEqual((await run("status")).data.auto, { on: true, left: 3, mode: "standard" });
});

test("next --auto does nothing while the autopilot is off", async () => {
  const { backlogText, run } = await setup();
  const r = await run("next", "--auto");
  assert.equal(r.code, 0);
  assert.deepEqual(r.data, { id: null, started: false, reason: "autopilot off" });
  assert.equal(backlogText(), BACKLOG);
});

test("next --auto starts one job, counts the budget down and switches off at 0", async () => {
  const { board, run } = await setup({ maxParallel: 3 });
  await run("auto", "on", "--jobs", "2");
  assert.equal((await run("next", "--auto")).data.id, "001-export-as-csv");
  assert.deepEqual(board().auto, { on: true, left: 1, mode: "standard" });
  assert.equal((await run("next", "--auto")).data.id, "002-dark-mode");
  assert.deepEqual(board().auto, { on: false, left: null, mode: "standard" });
  assert.deepEqual(board().jobs.map((/** @type {any} */ j) => j.mode), ["standard", "standard"], "the last one keeps the mode it was started in");
  assert.equal((await run("next", "--auto")).data.reason, "autopilot off");
});

test("next --auto starts a line while fewer than maxParallel jobs need the human", async () => {
  const { board, repo, run } = await setup({ maxParallel: 2 });
  await run("auto", "on");
  await run("next", "--auto");
  const b = board();
  b.jobs[0].stage = "needs-human";
  writeFiles(repo, { "factory/board.json": JSON.stringify(b) });
  const r = await run("next", "--auto");
  assert.equal(r.data.started, true);
  assert.equal(r.data.id, "002-dark-mode");
});

test("next --auto stops when maxParallel jobs need the human", async () => {
  const { board, repo, run } = await setup({ maxParallel: 2, backlog: `${BACKLOG}- [ ] Third\n` });
  await run("auto", "on");
  await run("next", "--auto");
  await run("next", "--auto");
  const b = board();
  for (const j of b.jobs) j.stage = "needs-human";
  writeFiles(repo, { "factory/board.json": JSON.stringify(b) });
  const r = await run("next", "--auto");
  assert.deepEqual(r.data, { id: null, started: false, reason: "2 jobs need the human: 001-export-as-csv, 002-dark-mode" });
  assert.equal(board().jobs.length, 2);
});

test("next --auto creates no job without a free slot or while jobs are queued", async () => {
  const { board, run } = await setup({ maxParallel: 1 });
  await run("auto", "on");
  await run("next", "--auto");
  const r = await run("next", "--auto");
  assert.equal(r.data.started, false);
  assert.match(r.data.reason, /no free slot/);
  assert.equal(board().jobs.length, 1);
  await run("job", "new", "manual feature");
  assert.match((await run("next", "--auto")).data.reason, /queued/);
  assert.equal(board().jobs.length, 2);
});

test("next --auto with an empty backlog reports it and keeps the autopilot on", async () => {
  const { board, run } = await setup({ backlog: "# Backlog\n" });
  await run("auto", "on");
  const r = await run("next", "--auto");
  assert.equal(r.code, 0);
  assert.deepEqual(r.data, { id: null, started: false, reason: "backlog empty" });
  assert.equal(board().auto.on, true);
});

test("next --auto starts nothing before the walking skeleton gave the repo components", async () => {
  const config = { version: 1, components: {} };
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify(config), "factory/backlog.md": BACKLOG });
  setManager(repo);
  const c = fakeCtx({ cwd: repo, home: mkdtempSync(join(tmpdir(), "fx-home-")), env: { HC_TERMINAL_ID: "t2y" },
    responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" } } } });
  await main(["auto", "on"], c);
  await main(["next", "--auto", "--json"], c);
  assert.match(lastJson(c).reason, /walking skeleton/);
});

test("next skips a line that waits for an unfinished predecessor", async () => {
  const { board, backlogText, run } = await setup({ backlog: "# Backlog\n\n- [ ] A – a (after: B)\n- [ ] B – b\n" });
  const r = await run("next");
  assert.equal(r.data.id, "001-b");
  assert.equal(board().jobs[0].feature, "B – b");
  assert.equal(board().jobs[0].capability, null);
  assert.match(backlogText(), /- \[ \] A – a \(after: B\)\n- \[x\] B – b → 001-b\n$/);
});

test("next puts the cap tag on the job, not in its feature", async () => {
  const { board, backlogText, run } = await setup({ backlog: "# Backlog\n\n- [ ] B – b (cap: cap-x)\n" });
  await run("next");
  assert.equal(board().jobs[0].capability, "cap-x");
  assert.equal(board().jobs[0].specCheck, false);
  assert.equal(board().jobs[0].feature, "B – b");
  assert.equal(backlogText(), "# Backlog\n\n- [x] B – b (cap: cap-x) → 001-b\n");
});

test("next exits 3 when all open lines wait, also with --auto", async () => {
  const backlog = "# Backlog\n\n- [ ] A – a (after: B)\n- [x] B – b → 001-b\n";
  const { run } = await setup({ backlog });
  const r = await run("next");
  assert.equal(r.code, 3);
  assert.match(r.data.error, /all open lines wait: A after B/);
  await run("auto", "on");
  const a = await run("next", "--auto");
  assert.equal(a.data.reason, "all open lines wait: A after B");
  assert.equal(a.data.blocked, undefined);
});

test("next exits 3 on an after: title that matches no line and creates no job", async () => {
  const { run } = await setup({ backlog: "# Backlog\n\n- [ ] A – a (after: Nope)\n" });
  const r = await run("next");
  assert.equal(r.code, 3);
  assert.match(r.data.error, /line 3: after "Nope": no line has this title/);
  await run("auto", "on");
  const a = await run("next", "--auto");
  assert.equal(a.code, 3);
  assert.match(a.data.error, /line 3: after "Nope": no line has this title/);
  assert.equal((await run("status")).data.jobs.length, 0);
});

test("next starts other lines past one that is blocked by a dropped predecessor", async () => {
  const { run } = await setup({ backlog: "# Backlog\n\n- [-] B – b (dropped: dup)\n- [ ] A – a (after: B)\n- [ ] C – c\n" });
  const r = await run("next");
  assert.equal(r.data.id, "001-c");
  assert.deepEqual(r.data.blocked, ["A after dropped B"]);
});

test("the autopilot pauses for a [~] line, manual next does not start it", async () => {
  const { run } = await setup({ backlog: "# Backlog\n\n- [~] A – a (cap: cap-x)\n- [ ] C – c\n" });
  await run("auto", "on");
  const a = await run("next", "--auto");
  assert.equal(a.data.started, false);
  assert.equal(a.data.reason, "capability cap-x waits for the human check");
  const r = await run("next");
  assert.equal(r.data.id, "001-c");
});

test("next exits 3 naming the blocked lines when only blocked lines are open", async () => {
  const { run } = await setup({ backlog: "# Backlog\n\n- [-] B – b (dropped: dup)\n- [ ] A – a (after: B)\n" });
  const r = await run("next");
  assert.equal(r.code, 3);
  assert.match(r.data.error, /^all open lines are blocked: A after dropped B$/);
});

test("next names the blocked lines in its text also when it starts or queues a job", async () => {
  const { runText } = await setup({ maxParallel: 1, backlog: "# Backlog\n\n- [-] B – b (dropped: dup)\n- [ ] A – a (after: B)\n- [ ] C – c\n- [ ] D – d\n" });
  const started = await runText("next");
  assert.equal(started.code, 0);
  assert.match(started.text, /^started 001-c/m);
  assert.match(started.text, /^blocked: A after dropped B$/m);
  const queued = await runText("next");
  assert.match(queued.text, /^queued 002-d/m);
  assert.match(queued.text, /^blocked: A after dropped B$/m);
});

test("AC7: a job made by next has preset null until its first start fixes the active one", async () => {
  const { board, run } = await setup({ maxParallel: 1 });
  await run("next");
  const r = await run("next");
  assert.equal(r.data.started, false);
  assert.deepEqual(board().jobs.map((/** @type {{preset: unknown}} */ j) => j.preset), ["Claude Code low", null]);
});

test("next refuses a symlinked backlog: exit 3, no job, the link stays", async () => {
  const { repo, run } = await setup();
  const out = join(mkdtempSync(join(tmpdir(), "fx-out-")), "id_key");
  writeFileSync(out, "- [ ] PRIVATE KEY\n");
  rmSync(join(repo, "factory/backlog.md"));
  symlinkSync(out, join(repo, "factory/backlog.md"));
  const r = await run("next");
  assert.equal(r.code, 3);
  assert.match(r.data.error, /^factory\/backlog\.md is not a plain file/);
  assert.ok(lstatSync(join(repo, "factory/backlog.md")).isSymbolicLink());
  assert.equal(readFileSync(out, "utf8"), "- [ ] PRIVATE KEY\n");
});

test("the autopilot does not count waiting jobs", async () => {
  const { board, run, repo } = await setup({ maxParallel: 1 });
  await run("next");
  await run("auto", "on");
  const b = board();
  b.jobs[0].stage = "waiting";
  b.jobs[0].waitingFor = "009-x";
  writeFileSync(join(repo, "factory/board.json"), JSON.stringify(b));
  const r = await run("next", "--auto");
  assert.equal(r.data.started, true, JSON.stringify(r.data));
});

test("next with a queued skeleton says to start it; a running one says to wait", async () => {
  const config = { version: 1, components: {} };
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify(config), "factory/backlog.md": BACKLOG });
  setManager(repo);
  const c = fakeCtx({ cwd: repo, home: mkdtempSync(join(tmpdir(), "fx-home-")), env: { HC_TERMINAL_ID: "t2y" },
    responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" } } } });
  await main(["job", "new", "Walking skeleton: first run"], c);
  assert.equal(await main(["next"], c), 3);
  assert.match(c.errors.join("\n"),
    /the walking skeleton job 001-walking-skeleton is queued: start it with factory job start 001-walking-skeleton/);
  const file = join(repo, "factory/board.json");
  const board = JSON.parse(readFileSync(file, "utf8"));
  board.jobs[0].stage = "build";
  writeFileSync(file, JSON.stringify(board));
  c.errors.length = 0;
  assert.equal(await main(["next"], c), 3);
  assert.match(c.errors.join("\n"), /the walking skeleton job 001-walking-skeleton runs: wait for its merge/);
});

test("AC7 two factory next at once take two lines, and both marks stay", async () => {
  const { board, backlogText, run } = await setup();
  const [a, b] = await Promise.all([run("next"), run("next")]);
  assert.deepEqual([a.code, b.code], [0, 0]);
  assert.deepEqual([a.data.id, b.data.id].sort(), ["001-export-as-csv", "002-dark-mode"]);
  assert.equal(board().jobs.length, 2);
  assert.equal(backlogText(), "# Backlog\n\nIntro text.\n\n- [x] old → 001-old\n- [x] Export as CSV → 001-export-as-csv\n- [x] Dark mode → 002-dark-mode\n");
});

test("AC7 the backlog is free again when the job starts: a start takes a while", async () => {
  const { repo, run } = await setup();
  let locked = null;
  const r = await run("next", { onRun: () => { locked = existsSync(join(repo, "factory/backlog.md.lock")); } });
  assert.deepEqual([r.code, locked], [0, false]);
});

test("bug-jobs AC3 a (diagnose) line becomes a bug job, and does not wait in factory/later.md for one", async () => {
  const { board, run, repo } = await setup({ backlog: "# Backlog\n\n- [ ] Tables break on page 9 – src/a.js (diagnose)\n- [ ] Second – src/a.js (diagnose)\n" });
  const r = await run("next");
  assert.equal(r.code, 0);
  assert.deepEqual([board().jobs[0].diagnose, board().jobs[0].type, board().jobs[0].feature], ["fix", "bugfix", "Tables break on page 9 – src/a.js"]);
  const c = await run("manager", "claim").then(() => run("triage", "later", "Second"));
  assert.equal(c.code, 3);
  assert.match(c.data.error, /"Second" stays in the backlog: it is a bug somebody reported/);
  assert.equal(existsSync(join(repo, "factory/later.md")), false);
});
