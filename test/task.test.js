import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { hcRunOutput, programOf } from "./helpers/fixtures.js";
import { commit, git, makeRepo, writeFiles } from "./helpers/git-repo.js";
import { CONFIG, patchJob, setManager, startedJob } from "./helpers/job-setup.js";
import { DEEPSEEK, writePresets, writeSettingsFile } from "./helpers/presets.js";

const setup = startedJob;
const jobDir = (/** @type {string} */ repo) => join(repo, "factory/jobs/001-export");

test("a task whose dependency is not merged waits: exit 3", async () => {
  const { ctx } = await setup();
  const c = ctx();
  assert.equal(await main(["task", "start", "001-export", "t2-api"], c), 3);
  assert.match(c.errors.join(""), /t2-api waits for t1-contract \(not merged yet\)/);
});

test("task start: worktree from the job branch, developer in the job's space, tab, status", async () => {
  const { repo, ctx, space, wt } = await setup();
  const c = ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-contract", "--json"], c), 0);
  const taskWt = join(wt, "factory-001-export-t1-contract");
  assert.equal(git(taskWt, "rev-parse", "--abbrev-ref", "HEAD"), "factory/001-export-t1-contract");
  const run = c.calls.find((x) => x.cmd === "hc" && x.args[0] === "run")?.args ?? [];
  assert.ok(!run.includes("--outlive-parent"));
  assert.deepEqual(run.slice(0, 7), ["run", "--json", "--bg", "--keep", "--name", "dev-mr001-t1-contract", "--cwd"]);
  assert.equal(run[9], `herdr.space=${space}`);
  assert.deepEqual(programOf(run).slice(0, 5), ["claude", "--permission-mode", "auto", "--agent", "factory-developer"]);
  assert.match(programOf(run)[5], /^Job 001-export, task t1-contract, component core\. .*Lead: lead-mr001\. Test terminal: tests-mr001-t1-contract\./);
  const tab = c.calls.find((x) => x.cmd === "herdr-app")?.args ?? [];
  assert.deepEqual(JSON.parse(tab[2]).name, "t1-contract");
  const lead = JSON.parse(readFileSync(join(jobDir(repo), "status/lead.json"), "utf8"));
  assert.deepEqual(lead.tasks, { "t1-contract": "working" });
  const dev = JSON.parse(readFileSync(join(jobDir(repo), "status/developer-t1-contract.json"), "utf8"));
  assert.deepEqual([dev.terminal, dev.component, dev.state], ["dev-mr001-t1-contract", "core", "working"]);
});

test("once t1 is merged t2 starts; starting t1 again reuses its worktree", async () => {
  const { repo, ctx } = await setup();
  await main(["task", "start", "001-export", "t1-contract"], ctx());
  writeFiles(repo, { "factory/jobs/001-export/status/lead.json": JSON.stringify({ tasks: { "t1-contract": "merged" } }) });
  assert.equal(await main(["task", "start", "001-export", "t2-api"], ctx()), 0);
  const c = ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-contract", "--json"], c), 0);
  assert.equal(JSON.parse(c.output.at(-1) ?? "{}").resumed, true);
  assert.match(c.calls.find((x) => x.args[0] === "run")?.args.at(-1) ?? "", /Continue: first run factory job state 001-export --task t1-contract and follow it\. Read your task report/);
});

test("an unknown task or component is a usage error", async () => {
  const { repo, ctx } = await setup();
  assert.equal(await main(["task", "start", "001-export", "t9-x"], ctx()), 2);
  writeFiles(repo, { "factory/jobs/001-export/plan.md": "- t1-a | web | after: - | x\n" });
  const c = ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-a"], c), 2);
  assert.match(c.errors.join(""), /component "web" is not in factory\/project.json/);
});

test("AC8: a task id that makes the test terminal's name too long stops task start before the worktree", async () => {
  // Job 1000 with a code: dev-xx1000-<20> fits in 32 characters, tests-xx1000-<20> does not.
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify(CONFIG), "src/types.ts": "a\n" });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const ctx = () => fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" },
    responses: { hc: { run: (/** @type {string[]} */ args) => ({ code: 0, stdout: hcRunOutput(args[args.indexOf("--name") + 1]), stderr: "" }),
      ls: { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" } } } });
  assert.equal(await main(["job", "new", "old"], ctx()), 0);
  const file = join(repo, "factory/board.json");
  const b = JSON.parse(readFileSync(file, "utf8"));
  writeFiles(repo, { "factory/board.json": JSON.stringify({ ...b, jobs: [{ ...b.jobs[0], id: "999-old", branch: "factory/999-old" }] }) });
  assert.equal(await main(["job", "new", "x"], ctx()), 0);
  setManager(repo);
  assert.equal(await main(["job", "start", "1000-x"], ctx()), 0);
  const task = "t1-abcdefghijklmnopq";
  writeFiles(repo, { "factory/jobs/1000-x/plan.md": `## Tasks\n- ${task} | core | after: - | src/types.ts\n- t2-b | core | after: - | src/b.ts\n` });
  patchJob({ repo }, (j) => { j.stage = "plan"; }, "1000-x");
  const c = ctx();
  assert.equal(await main(["task", "start", "1000-x", task], c), 2);
  assert.match(c.errors.join(""), /is too long for hc \(32 characters\)/);
  assert.equal(existsSync(join(home, ".herdr/worktrees/my repo", `factory-1000-x-${task}`)), false);
  assert.equal(git(repo, "branch", "--list", `factory/1000-x-${task}`), "");
  assert.ok(!c.calls.some((x) => x.cmd === "hc" && x.args[0] === "run"));
});

// ---------- presets ----------

const DEV_FILE = "---\nname: factory-developer\nmodel: opus\n---\nYou build one task. $(x) \"q\"\n";
const PI_OFF = 'preset "DeepSeek" uses pi, but Pi is off in ~/.config/factory/settings.json: run factory settings --pi on, or choose a claude preset';
/** @param {{calls: {cmd: string, args: string[]}[]}} c */
const hcRuns = (c) => c.calls.filter((x) => x.cmd === "hc" && x.args[0] === "run").map((x) => x.args);
const afterDashes = programOf;
/** @param {{errors: string[], output: string[]}} c @returns {string} */
const errorOf = (c) => c.errors.join("").trim() || JSON.parse(c.output.at(-1) ?? "{}").error;

/** A started job whose board preset is `preset`, Pi on, the DeepSeek file. @param {string} preset @param {object} [settings] */
async function presetJob(preset, settings = { pi: true }) {
  const s = await setup({ files: { ".claude/agents/factory-developer.md": DEV_FILE } });
  writePresets(s.home, DEEPSEEK);
  writeSettingsFile(s.home, settings);
  const b = s.board();
  writeFiles(s.repo, { "factory/board.json": JSON.stringify({ ...b, jobs: [{ ...b.jobs[0], stage: "build", preset }] }) });
  return s;
}

test("AC9: a Claude Code job starts the developer as before: no pi, no .pi, no trust", async () => {
  const s = await setup();
  assert.equal(s.board().jobs[0].preset, "Claude Code low");
  const c = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-contract", "--json"], c), 0);
  const argv = afterDashes(hcRuns(c)[0]);
  assert.deepEqual(argv.slice(0, 5), ["claude", "--permission-mode", "auto", "--agent", "factory-developer"]);
  assert.equal(argv.length, 6);
  assert.equal(JSON.parse(c.output.at(-1) ?? "{}").preset, "Claude Code low");
  assert.deepEqual(c.calls.filter((x) => x.cmd === "pi"), []);
  assert.ok(!existsSync(join(s.taskWt("t1-contract"), ".pi")));
  assert.ok(!existsSync(join(s.home, ".pi")));
});

test("AC9: a job without a preset field and a broken presets.json still start a claude developer", async () => {
  const s = await setup();
  const { preset: _, ...old } = s.board().jobs[0];
  writeFiles(s.repo, { "factory/board.json": JSON.stringify({ ...s.board(), jobs: [old] }) });
  writePresets(s.home, '{"presets":');
  writeSettingsFile(s.home, { pi: true, preset: "DeepSeek" });
  const c = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], c), 0);
  assert.equal(afterDashes(hcRuns(c)[0])[0], "claude");
});

test("AC12: a pi developer starts in its task worktree with that worktree's prompt, trusted there", async () => {
  const s = await presetJob("DeepSeek");
  const taskWt = s.taskWt("t1-contract");
  const c = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-contract", "--json"], c), 0, errorOf(c));
  const runs = hcRuns(c);
  assert.equal(runs.length, 1);
  assert.equal(runs[0][runs[0].indexOf("--cwd") + 1], taskWt);
  const argv = afterDashes(runs[0]);
  assert.deepEqual(argv.slice(0, 5), ["pi", "--model", "openrouter/~deepseek/deepseek-flash-latest", "--append-system-prompt", 'You build one task. $(x) "q"']);
  assert.equal(argv[5], "--append-system-prompt");
  assert.match(argv[6], /confirmProjectAgents: false/);
  assert.equal(argv.length, 8);
  assert.match(argv[7], /^Job 001-export, task t1-contract, component core\. .*Lead: lead-mr001\. Test terminal: tests-mr001-t1-contract\./);
  assert.deepEqual(c.calls.filter((x) => x.cmd === "sh" || x.cmd === "bash" || x.args.includes("-c")), []);
  assert.deepEqual(JSON.parse(readFileSync(join(s.home, ".pi/agent/trust.json"), "utf8")), { [taskWt]: true });
  assert.ok(!existsSync(join(taskWt, ".pi")), "developers get no agent copies");
  assert.equal(JSON.parse(c.output.at(-1) ?? "{}").preset, "DeepSeek");
});

test("AC10: a DeepSeek job with Pi off starts no developer: exit 3, no worktree, status files unchanged", async () => {
  const s = await presetJob("DeepSeek", { pi: false });
  writeFiles(s.repo, { "factory/jobs/001-export/status/lead.json": JSON.stringify({ tasks: { "t1-contract": "merged" } }),
    "factory/jobs/001-export/status/developer-t2-api.json": '{"state":"blocked"}' });
  const c = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t2-api"], c), 3);
  assert.equal(errorOf(c), PI_OFF);
  assert.deepEqual(hcRuns(c), []);
  assert.equal(readFileSync(join(jobDir(s.repo), "status/lead.json"), "utf8"), JSON.stringify({ tasks: { "t1-contract": "merged" } }));
  assert.equal(readFileSync(join(jobDir(s.repo), "status/developer-t2-api.json"), "utf8"), '{"state":"blocked"}');
  assert.ok(!existsSync(s.taskWt("t2-api")));
  assert.ok(!existsSync(join(s.home, ".pi")));
});

test("AC10: Pi off is reported before a dependency wait", async () => {
  const s = await presetJob("DeepSeek", { pi: false });
  const c = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t2-api"], c), 3);
  assert.equal(errorOf(c), PI_OFF);
});

test("AC8: a gone preset stops task start with the same text", async () => {
  const s = await presetJob("Gone");
  const c = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], c), 3);
  assert.equal(errorOf(c), 'job 001-export uses preset "Gone", which is not in ~/.config/factory/presets.json: add it back, then run this again');
  assert.deepEqual(hcRuns(c), []);
  assert.ok(!existsSync(s.taskWt("t1-contract")));
});

test("task start refuses a broken lead.json before it creates the task worktree", async () => {
  const s = await setup();
  writeFiles(s.jobDir, { "status/lead.json": '{"tasks":{"t1-contract":"working"}' });
  const c = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], c), 3);
  assert.match(c.errors.join(""), /^JOB\/status\/lead\.json is not valid JSON: factory status set 001-export lead --reset/);
  assert.equal(existsSync(s.taskWt("t1-contract")), false);
  assert.deepEqual(c.calls.filter((x) => x.cmd === "hc" && x.args[0] === "run"), []);
  assert.equal(readFileSync(join(s.jobDir, "status/lead.json"), "utf8"), '{"tasks":{"t1-contract":"working"}');
});

test("task merge refuses a broken lead.json before git", async () => {
  const s = await setup();
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], s.ctx()), 0);
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b\n" });
  writeFiles(s.jobDir, { "status/lead.json": "[]" });
  const tip = git(s.repo, "rev-parse", "factory/001-export");
  const c = s.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t1-contract"], c), 3);
  assert.match(c.errors.join(""), /lead\.json is not valid JSON/);
  assert.equal(git(s.repo, "rev-parse", "factory/001-export"), tip);
  assert.equal(readFileSync(join(s.jobDir, "status/lead.json"), "utf8"), "[]");
});

test("P4: the developer's name carries the code of the job's lead, and the message names the task's test terminal", async () => {
  const { repo, ctx, board } = await setup();
  const code = board().jobs[0].lead.slice("lead-".length, -"001".length);
  assert.match(code, /^[a-z0-9]{2}$/);
  const c = ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-contract", "--json"], c), 0);
  const run = c.calls.find((x) => x.cmd === "hc" && x.args[0] === "run")?.args ?? [];
  assert.equal(run[run.indexOf("--name") + 1], `dev-${code}001-t1-contract`);
  assert.match(run.at(-1) ?? "", new RegExp(`Lead: lead-${code}001\\. Test terminal: tests-${code}001-t1-contract\\.`));
  const dev = JSON.parse(readFileSync(join(jobDir(repo), "status/developer-t1-contract.json"), "utf8"));
  assert.equal(dev.terminal, `dev-${code}001-t1-contract`);
});

test("P4: a job with an old lead name gets an old developer name", async () => {
  const { repo, ctx, board } = await setup();
  writeFiles(repo, { "factory/board.json": JSON.stringify({ ...board(), jobs: [{ ...board().jobs[0], lead: "lead-001" }] }) });
  const c = ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-contract", "--json"], c), 0);
  const run = c.calls.find((x) => x.cmd === "hc" && x.args[0] === "run")?.args ?? [];
  assert.equal(run[run.indexOf("--name") + 1], "dev-001-t1-contract");
  assert.match(run.at(-1) ?? "", /Test terminal: tests-001-t1-contract\./);
});

test("P4: a foreign live dev-001-<task> does not block the task; its own one does", async () => {
  const { repo, ctx, board, taskWt } = await setup();
  writeFiles(repo, { "factory/board.json": JSON.stringify({ ...board(), jobs: [{ ...board().jobs[0], lead: "lead-001" }] }) });
  const ls = (/** @type {string} */ cwd) => ctx({ responses: { hc: { run: (/** @type {string[]} */ args) => ({ code: 0, stdout: JSON.stringify({ address: "t50", name: args[args.indexOf("--name") + 1] }), stderr: "" }),
    ls: { code: 0, stdout: JSON.stringify({ terminals: [{ address: "t9", name: "dev-001-t1-contract", cwd, state: "live" }] }), stderr: "" } } } });
  let c = ls("/other/repo-worktree");
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], c), 0);
  // Its own one runs in the task worktree, which git lists for this repo once the first start made it.
  c = ls(taskWt("t1-contract"));
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], c), 3);
  assert.match(c.errors.join(""), /dev-001-t1-contract is already running/);
});

test("AC8 task start before factory go, or while the job waits: exit 3 and no worktree", async () => {
  const s = await setup();
  for (const stage of ["spec", "audit", "waiting"]) {
    patchJob(s, (j) => { j.stage = stage; });
    const c = s.ctx();
    assert.equal(await main(["task", "start", "001-export", "t1-contract"], c), 3);
    assert.deepEqual(c.errors, [`001-export is at stage ${stage}: factory go 001-export first`]);
    assert.equal(existsSync(s.taskWt("t1-contract")), false);
  }
  patchJob(s, (j) => { j.stage = "plan"; });
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], s.ctx()), 0);
});

test("no task starts while a spec, design or findings check waits for the human; an escalate stops none", async () => {
  const s = await setup();
  for (const why of ["spec check", "design check", "findings check"]) {
    patchJob(s, (j) => { j.stage = "needs-human"; j.waitingFor = why; });
    const c = s.ctx();
    assert.equal(await main(["task", "start", "001-export", "t1-contract"], c), 3, why);
    assert.deepEqual(c.errors, [`001-export waits for the human (${why}): start tasks after the answer`]);
    assert.equal(existsSync(s.taskWt("t1-contract")), false);
  }
  patchJob(s, (j) => { j.waitingFor = "escalate"; });
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], s.ctx()), 0);
});

test("a task worktree gets the job's build folder, but none when the checks run in VMs", async () => {
  for (const vm of [undefined, { image: "debian:trixie" }]) {
    const { ctx, wt } = await setup();
    const job = join(wt, "factory-001-export");
    writeFiles(job, { "factory/project.json": JSON.stringify({ ...CONFIG, seed: [{ dir: "target" }], ...(vm ? { vm } : {}) }), "target/app": "built\n" });
    const c = ctx();
    assert.equal(await main(["task", "start", "001-export", "t1-contract"], c), 0, c.errors.join("\n"));
    assert.equal(c.calls.some((x) => x.cmd === "flock" && x.args.includes("cp")), !vm);
  }
});
