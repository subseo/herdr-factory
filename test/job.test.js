import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { makeRepo, git, writeFiles } from "./helpers/git-repo.js";
import { hcLsIn, hcRunOutput, programOf } from "./helpers/fixtures.js";
import { DEEPSEEK, writePresets, writeSettingsFile } from "./helpers/presets.js";

const CONFIG = JSON.stringify({ version: 1, maxParallel: 1, components: { app: { paths: ["**"], test: "true" } } });

/** A repo with project.json and a home without herdr settings. */
async function setup() {
  const repo = await makeRepo("my repo", { "factory/project.json": CONFIG, "src/a.txt": "a" });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  /** @param {object} [over] */
  const ctx = (over = {}) => fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" },
    responses: { hc: { run: (args) => ({ code: 0, stdout: hcRunOutput(args[args.indexOf("--name") + 1]), stderr: "" }),
      ls: { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" } } }, ...over });
  return { repo, home, ctx, wt: join(home, ".herdr/worktrees/my repo") };
}
const board = (/** @type {string} */ repo) => JSON.parse(readFileSync(join(repo, "factory/board.json"), "utf8"));
const json = (/** @type {{output: string[]}} */ c) => JSON.parse(c.output.at(-1) ?? "{}");

test("job new makes a short valid id from a German feature and queues it", async () => {
  const { repo, ctx } = await setup();
  const c = ctx();
  assert.equal(await main(["job", "new", "Über-Dialog: Autor & Version", "--json"], c), 0);
  assert.deepEqual(json(c), { id: "001-ueber-dialog-autor", preset: null, specCheck: false, design: false, review: null });
  const b = board(repo);
  assert.deepEqual(b.queue, ["001-ueber-dialog-autor"]);
  assert.equal(b.jobs[0].feature, "Über-Dialog: Autor & Version");
  assert.equal(b.jobs[0].stage, "queued");
});

test("job start: worktree, lead in a new space, renames, board – also when called from a worktree", async () => {
  const { repo, ctx, wt } = await setup();
  await main(["job", "new", "export"], ctx());
  const other = join(repo, "..", "elsewhere");
  git(repo, "worktree", "add", "-q", "-b", "side", other);
  const c = ctx({ cwd: other });
  assert.equal(await main(["job", "start", "001-export", "--json"], c), 0);
  const jobWt = join(wt, "factory-001-export");
  assert.equal(git(jobWt, "rev-parse", "--abbrev-ref", "HEAD"), "factory/001-export");
  const run = c.calls.find((x) => x.cmd === "hc" && x.args[0] === "run")?.args ?? [];
  assert.deepEqual(run.slice(0, 8), ["run", "--json", "--bg", "--outlive-parent", "--keep", "--name", "lead-mr001", "--cwd"]);
  assert.equal(run[8], jobWt);
  assert.match(run[10], /^herdr\.space=sp[0-9a-f]{32}$/);
  assert.match(run[12], /^herdr\.tab=tb[0-9a-f]{32}$/);
  assert.deepEqual(programOf(run).slice(0, 5), ["claude", "--permission-mode", "auto", "--agent", "factory-lead"]);
  assert.match(programOf(run)[5], /^Job 001-export\. REPO=.*my repo\. JOB=.*factory\/jobs\/001-export\. Manager=t2y\. Test terminal: tests-mr001\./);
  const space = run[10].slice("herdr.space=".length);
  const renames = c.calls.filter((x) => x.cmd === "herdr-app" && x.args[0] === "do").map((x) => x.args.slice(0, 3));
  assert.deepEqual(renames, [["do", "space.rename", JSON.stringify({ id: space, name: "001-export" })],
    ["do", "tab.rename", JSON.stringify({ id: run[12].slice("herdr.tab=".length), name: "Job mr001" })]]);
  const b = board(repo);
  assert.deepEqual([b.queue, b.jobs[0].stage, b.jobs[0].lead, b.jobs[0].space], [[], "spec", "lead-mr001", space]);
  assert.ok(existsSync(join(repo, "factory/jobs/001-export/status")));
  assert.deepEqual(json(c).lead, "lead-mr001");
});

test("no free slot: the job stays queued, exit 3", async () => {
  const { repo, ctx } = await setup();
  await main(["job", "new", "a"], ctx());
  await main(["job", "new", "b"], ctx());
  await main(["job", "start", "001-a"], ctx());
  const c = ctx();
  assert.equal(await main(["job", "start", "002-b"], c), 3);
  assert.match(c.errors.join(""), /no free slot \(1 of 1 running: 001-a\)/);
  assert.deepEqual(board(repo).queue, ["002-b"]);
});

test("job start counts no needs-human job as a slot holder", async () => {
  const { repo, ctx } = await setup();
  await main(["job", "new", "a"], ctx());
  await main(["job", "new", "b"], ctx());
  await main(["job", "start", "001-a"], ctx());
  const b = board(repo);
  b.jobs[0].stage = "needs-human";
  writeFileSync(join(repo, "factory/board.json"), JSON.stringify(b));
  assert.equal(await main(["job", "start", "002-b"], ctx()), 0);
  assert.equal(board(repo).jobs[1].stage, "spec");
});

test("a job whose lead is alive is not started twice", async () => {
  const { ctx, wt } = await setup();
  await main(["job", "new", "a"], ctx());
  await main(["job", "start", "001-a"], ctx());
  const c = ctx({ responses: { hc: { ls: { code: 0, stdout: hcLsIn(wt), stderr: "" } } } });
  assert.equal(await main(["job", "start", "001-a"], c), 3);
  assert.match(c.errors.join(""), /lead-mr001 is already running/);
});

test("resume: a started job without a live lead gets a new lead, keeps its stage", async () => {
  const { repo, ctx } = await setup();
  await main(["job", "new", "a"], ctx());
  await main(["job", "start", "001-a"], ctx());
  writeFiles(repo, { "factory/board.json": JSON.stringify({ ...board(repo), jobs: [{ ...board(repo).jobs[0], stage: "build" }] }) });
  const c = ctx();
  assert.equal(await main(["job", "start", "001-a", "--json"], c), 0);
  assert.equal(json(c).resumed, true);
  assert.equal(board(repo).jobs[0].stage, "build");
  assert.match(c.calls.find((x) => x.args[0] === "run")?.args.at(-1) ?? "", /Resume this job from its files\./);
});

test("job start tells the lead about the capability document and its feature", async () => {
  const { repo, ctx } = await setup();
  const { createJob } = await import("../src/commands/job.js");
  const id = await createJob(repo, "Login-Form – x", { capability: "cap-x" });
  const c = ctx();
  assert.equal(await main(["job", "start", id, "--json"], c), 0);
  const run = c.calls.find((x) => x.cmd === "hc" && x.args[0] === "run")?.args ?? [];
  assert.ok(run.at(-1)?.includes(`Capability: ${join(repo, "factory/capabilities/cap-x.md")} (your feature: ### Login-Form).`));
});

// ---------- presets ----------

const PI_OFF = 'preset "DeepSeek" uses pi, but Pi is off in ~/.config/factory/settings.json: run factory settings --pi on, or choose a claude preset';
/** The error a command printed, as text or in its --json output. @param {{errors: string[], output: string[]}} c @returns {string} */
const errorOf = (c) => c.errors.join("").trim() || json(c).error;
const afterDashes = programOf;
/** @param {{calls: {cmd: string, args: string[]}[]}} c */
const hcRuns = (c) => c.calls.filter((x) => x.cmd === "hc" && x.args[0] === "run").map((x) => x.args);
/** @param {string} repo @param {(job: any) => object} change */
const editJob = (repo, change) =>
  writeFiles(repo, { "factory/board.json": JSON.stringify({ ...board(repo), jobs: [{ ...board(repo).jobs[0], ...change(board(repo).jobs[0]) }] }) });

test("AC7: job new --preset stores the preset on the job, --json says it", async () => {
  const { repo, home, ctx } = await setup();
  writeSettingsFile(home, { pi: true });
  writePresets(home, DEEPSEEK);
  const c = ctx();
  assert.equal(await main(["job", "new", "--preset", "DeepSeek", "Add login", "--json"], c), 0);
  assert.deepEqual(json(c), { id: "001-add-login", preset: "DeepSeek", specCheck: false, design: false, review: null });
  assert.equal(board(repo).jobs[0].preset, "DeepSeek");
  assert.equal(await main(["job", "new", "--preset", "Claude Code", "Other"], ctx()), 0);
  assert.equal(board(repo).jobs[1].preset, "Claude Code low");
});

test("AC7: an unknown preset or a pi preset with Pi off adds no job", async () => {
  const { repo, home, ctx } = await setup();
  writePresets(home, DEEPSEEK);
  writeSettingsFile(home, { pi: true });
  await main(["job", "new", "first"], ctx());
  const before = readFileSync(join(repo, "factory/board.json"), "utf8");
  const c = ctx();
  assert.equal(await main(["job", "new", "--preset", "Nope", "Add login"], c), 2);
  assert.equal(errorOf(c), 'no preset "Nope": use one of Claude Code low, Claude Code high, DeepSeek, or add it to ~/.config/factory/presets.json');
  assert.equal(readFileSync(join(repo, "factory/board.json"), "utf8"), before);
  for (const settings of [{ pi: false }, {}]) {
    writeSettingsFile(home, settings);
    const d = ctx();
    assert.equal(await main(["job", "new", "--preset", "DeepSeek", "Add login"], d), 3);
    assert.equal(errorOf(d), PI_OFF);
    assert.equal(readFileSync(join(repo, "factory/board.json"), "utf8"), before);
  }
});

test("AC7: without --preset the job gets preset null; the usage names --preset", async () => {
  const { repo, ctx } = await setup();
  const c = ctx();
  assert.equal(await main(["job", "new", "Add login", "--json"], c), 0);
  assert.deepEqual(json(c), { id: "001-add-login", preset: null, specCheck: false, design: false, review: null });
  assert.equal(board(repo).jobs[0].preset, null);
  const d = ctx();
  assert.equal(await main(["job", "new"], d), 2);
  assert.equal(errorOf(d), 'usage: factory job new [--preset <name>] [--spec-check] [--design] [--diagnose | --diagnose-only | --review <target>…] [--repair] "<feature>"');
});

// ---------- spec check (012) ----------

test("AC1: job new --spec-check stores specCheck: true on the queued job, --json says it", async () => {
  const { repo, ctx } = await setup();
  const c = ctx();
  assert.equal(await main(["job", "new", "--spec-check", "Add login", "--json"], c), 0);
  assert.deepEqual(json(c), { id: "001-add-login", preset: null, specCheck: true, design: false, review: null });
  const b = board(repo);
  assert.deepEqual([b.jobs[0].specCheck, b.jobs[0].stage, b.queue], [true, "queued", ["001-add-login"]]);
});

test("AC1: job new --spec-check reports the spec check in its text", async () => {
  const { ctx } = await setup();
  const c = ctx();
  assert.equal(await main(["job", "new", "--spec-check", "Add login"], c), 0);
  assert.equal(c.output.at(-1), "queued 001-add-login (spec check)");
});

test("AC1: --preset and --spec-check combine", async () => {
  const { repo, ctx } = await setup();
  assert.equal(await main(["job", "new", "--preset", "Claude Code", "--spec-check", "Other"], ctx()), 0);
  assert.deepEqual([board(repo).jobs[0].preset, board(repo).jobs[0].specCheck], ["Claude Code low", true]);
});

test("AC2: without --spec-check the job has specCheck: false, the text has no mark", async () => {
  const { repo, ctx } = await setup();
  const c = ctx();
  assert.equal(await main(["job", "new", "Add login"], c), 0);
  assert.equal(c.output.at(-1), "queued 001-add-login");
  assert.equal(board(repo).jobs[0].specCheck, false);
});

test("AC2: createJob from a capability line gets specCheck: false", async () => {
  const { repo } = await setup();
  const { createJob } = await import("../src/commands/job.js");
  await createJob(repo, "Login-Form – x", { capability: "cap-x" });
  assert.deepEqual([board(repo).jobs[0].capability, board(repo).jobs[0].specCheck, board(repo).jobs[0].preset], ["cap-x", false, null]);
});

test("AC3: job start keeps specCheck: true", async () => {
  const { repo, ctx } = await setup();
  await main(["job", "new", "--spec-check", "a"], ctx());
  assert.equal(await main(["job", "start", "001-a"], ctx()), 0);
  assert.deepEqual([board(repo).jobs[0].stage, board(repo).jobs[0].specCheck], ["spec", true]);
});

test("AC3: a resume at stage build keeps specCheck: true", async () => {
  const { repo, ctx } = await setup();
  await main(["job", "new", "--spec-check", "a"], ctx());
  await main(["job", "start", "001-a"], ctx());
  editJob(repo, () => ({ stage: "build" }));
  const c = ctx();
  assert.equal(await main(["job", "start", "001-a", "--json"], c), 0);
  assert.equal(json(c).resumed, true);
  assert.deepEqual([board(repo).jobs[0].stage, board(repo).jobs[0].specCheck], ["build", true]);
});

test("AC3: a start without a free slot leaves the job queued with specCheck: true", async () => {
  const { repo, ctx } = await setup();
  await main(["job", "new", "a"], ctx());
  await main(["job", "start", "001-a"], ctx());
  await main(["job", "new", "--spec-check", "b"], ctx());
  const c = ctx();
  assert.equal(await main(["job", "start", "002-b"], c), 3);
  assert.match(errorOf(c), /^no free slot \(1 of 1 running: 001-a\)/);
  const b = board(repo);
  assert.deepEqual([b.jobs[1].stage, b.jobs[1].specCheck, b.queue], ["queued", true, ["002-b"]]);
});

test("AC8: a queued job with Claude Code keeps it while DeepSeek is active, and starts with claude", async () => {
  const { repo, home, ctx } = await setup();
  writePresets(home, DEEPSEEK);
  writeSettingsFile(home, { pi: true });
  await main(["job", "new", "--preset", "Claude Code", "a"], ctx());
  writeSettingsFile(home, { pi: true, preset: "DeepSeek" });
  const c = ctx();
  assert.equal(await main(["job", "start", "001-a", "--json"], c), 0);
  assert.equal(board(repo).jobs[0].preset, "Claude Code low");
  assert.equal(json(c).preset, "Claude Code low");
  assert.equal(afterDashes(hcRuns(c)[0])[0], "claude");
});

test("the first start takes the project's preset before the machine's; a job's own and a started job keep theirs", async () => {
  const { repo, home, ctx } = await setup();
  writePresets(home, { presets: { Mine: { harness: "claude" }, Here: { harness: "claude" } } });
  writeSettingsFile(home, { preset: "Mine" });
  await main(["job", "new", "a"], ctx());
  assert.equal(await main(["settings", "--preset", "Here", "--project"], ctx({ env: {} })), 0);
  assert.equal(await main(["job", "start", "001-a"], ctx()), 0);
  assert.equal(board(repo).jobs[0].preset, "Here");
  await main(["settings", "--preset", "default", "--project"], ctx({ env: {} }));
  assert.equal(await main(["job", "start", "001-a"], ctx()), 0);
  assert.equal(board(repo).jobs[0].preset, "Here");
  await main(["settings", "--preset", "Here", "--project"], ctx({ env: {} }));
  editJob(repo, () => ({ stage: "queued", preset: "Mine", lead: null }));
  assert.equal(await main(["job", "start", "001-a"], ctx()), 0);
  assert.equal(board(repo).jobs[0].preset, "Mine");
});

test("AC8: the first start writes the active preset on a job without one", async () => {
  const { repo, home, ctx } = await setup();
  writePresets(home, { presets: { Mine: { harness: "claude" } } });
  writeSettingsFile(home, { preset: "Mine" });
  await main(["job", "new", "a"], ctx());
  assert.equal(await main(["job", "start", "001-a"], ctx()), 0);
  assert.equal(board(repo).jobs[0].preset, "Mine");
});

test("AC8: a job from before presets (no field, not queued) resumes with claude, also with DeepSeek active", async () => {
  const { repo, home, ctx } = await setup();
  await main(["job", "new", "a"], ctx());
  await main(["job", "start", "001-a"], ctx());
  const { preset: _, ...old } = board(repo).jobs[0];
  writeFiles(repo, { "factory/board.json": JSON.stringify({ ...board(repo), jobs: [{ ...old, stage: "build" }] }) });
  assert.ok(!("preset" in board(repo).jobs[0]));
  writePresets(home, DEEPSEEK);
  writeSettingsFile(home, { pi: true, preset: "DeepSeek" });
  const c = ctx();
  assert.equal(await main(["job", "start", "001-a", "--json"], c), 0);
  assert.equal(afterDashes(hcRuns(c)[0])[0], "claude");
  assert.ok(!("preset" in board(repo).jobs[0]), "a resume never writes the field");
});

test("AC8: an active preset that is gone: exit 3, no hc run, the job is queued and in the queue", async () => {
  const { repo, home, ctx } = await setup();
  writePresets(home, DEEPSEEK);
  writeSettingsFile(home, { pi: true, preset: "Gone" });
  await main(["job", "new", "a"], ctx());
  const c = ctx();
  assert.equal(await main(["job", "start", "001-a"], c), 3);
  assert.equal(errorOf(c), 'job 001-a uses preset "Gone", which is not in ~/.config/factory/presets.json: add it back, then run this again');
  assert.deepEqual(hcRuns(c), []);
  const b = board(repo);
  assert.deepEqual([b.jobs[0].stage, b.queue, b.jobs[0].preset], ["queued", ["001-a"], null]);
});

test("AC8: a stored preset that is gone stops a resume too, the stage stays", async () => {
  const { repo, home, ctx } = await setup();
  await main(["job", "new", "a"], ctx());
  await main(["job", "start", "001-a"], ctx());
  editJob(repo, () => ({ stage: "build", preset: "Gone" }));
  const c = ctx();
  assert.equal(await main(["job", "start", "001-a"], c), 3);
  assert.equal(errorOf(c), 'job 001-a uses preset "Gone", which is not in ~/.config/factory/presets.json: add it back, then run this again');
  assert.equal(board(repo).jobs[0].stage, "build");
});

test("AC9: Claude Code starts the lead as before, a claude preset with lead haiku adds --model: no pi, no .pi, no trust", async () => {
  for (const active of [undefined, "Mine"]) {
    const { repo, home, ctx, wt } = await setup();
    writePresets(home, { presets: { Mine: { harness: "claude", models: { lead: "haiku" } } } });
    if (active) writeSettingsFile(home, { preset: active });
    await main(["job", "new", "export"], ctx());
    const c = ctx();
    assert.equal(await main(["job", "start", "001-export"], c), 0);
    const argv = afterDashes(hcRuns(c)[0]);
    assert.deepEqual(argv.slice(0, 5), ["claude", "--permission-mode", "auto", "--agent", "factory-lead"]);
    assert.deepEqual(argv.slice(5, -1), active ? ["--model", "haiku"] : []);
    assert.match(argv.at(-1) ?? "", /^Job 001-export\. REPO=.*my repo\. JOB=.*factory\/jobs\/001-export\. Manager=t2y\. Test terminal: tests-mr001\. Read factory\/README\.md, then run the feature loop\.$/);
    assert.deepEqual(c.calls.filter((x) => x.cmd === "pi"), []);
    assert.ok(!existsSync(join(wt, "factory-001-export/.pi")));
    assert.ok(!existsSync(join(home, ".pi/agent/trust.json")));
    assert.equal(board(repo).jobs[0].preset, active ?? "Claude Code low");
  }
});

test("a job that started on the old preset name resumes as Claude Code low, with the same command", async () => {
  const { repo, ctx } = await setup();
  await main(["job", "new", "a"], ctx());
  const first = ctx();
  assert.equal(await main(["job", "start", "001-a"], first), 0);
  editJob(repo, () => ({ preset: "Claude Code", stage: "build" }));
  const c = ctx();
  assert.equal(await main(["job", "start", "001-a", "--json"], c), 0);
  assert.equal(json(c).preset, "Claude Code low");
  assert.deepEqual(afterDashes(hcRuns(c)[0]).slice(0, -1), afterDashes(hcRuns(first)[0]).slice(0, -1));
});

test("AC9: a broken presets.json does not block a Claude Code job", async () => {
  const { repo, home, ctx } = await setup();
  writePresets(home, '{"presets":');
  await main(["job", "new", "a"], ctx());
  assert.equal(await main(["job", "start", "001-a"], ctx()), 0);
  assert.equal(board(repo).jobs[0].preset, "Claude Code low");
});

test("AC10: a queued DeepSeek job with Pi off: exit 3, no hc run, nothing written, first in the queue", async () => {
  for (const settings of [{ pi: false }, {}]) {
    const { repo, home, ctx, wt } = await setup();
    writePresets(home, DEEPSEEK);
    writeSettingsFile(home, { pi: true });
    await main(["job", "new", "--preset", "DeepSeek", "a"], ctx());
    await main(["job", "new", "b"], ctx());
    writeSettingsFile(home, settings);
    const before = readFileSync(join(repo, "factory/board.json"), "utf8");
    const c = ctx();
    assert.equal(await main(["job", "start", "001-a"], c), 3);
    assert.equal(errorOf(c), PI_OFF);
    assert.deepEqual(hcRuns(c), []);
    assert.equal(readFileSync(join(repo, "factory/board.json"), "utf8"), before);
    assert.deepEqual(board(repo).queue, ["001-a", "002-b"]);
    assert.ok(!existsSync(join(home, ".pi")));
    assert.ok(!existsSync(join(wt, "factory-001-a")));
  }
});

test("AC10: a DeepSeek job in review with Pi off: exit 3, the stage stays review", async () => {
  const { repo, home, ctx } = await setup();
  await main(["job", "new", "a"], ctx());
  await main(["job", "start", "001-a"], ctx());
  editJob(repo, () => ({ stage: "review", preset: "DeepSeek" }));
  writePresets(home, DEEPSEEK);
  writeSettingsFile(home, { pi: false });
  const c = ctx();
  assert.equal(await main(["job", "start", "001-a"], c), 3);
  assert.equal(errorOf(c), PI_OFF);
  assert.deepEqual(hcRuns(c), []);
  assert.equal(board(repo).jobs[0].stage, "review");
});

test("a refused first start puts the preset back to null", async () => {
  const { repo, home, ctx } = await setup();
  writePresets(home, DEEPSEEK);
  writeSettingsFile(home, { pi: true, preset: "DeepSeek" });
  await main(["job", "new", "a"], ctx());
  const c = ctx();
  // The repo has no .claude/agents: the pi lead can't be built after the slot was taken.
  assert.equal(await main(["job", "start", "001-a"], c), 1);
  assert.match(errorOf(c), /factory-lead\.md is missing: run factory update$/);
  const b = board(repo);
  assert.deepEqual([b.jobs[0].stage, b.queue, b.jobs[0].preset], ["queued", ["001-a"], null]);
});

test("a waiting job does not hold a slot", async () => {
  const { repo, ctx } = await setup();
  await main(["job", "new", "a"], ctx());
  await main(["job", "new", "b"], ctx());
  await main(["job", "start", "001-a"], ctx());
  const full = ctx();
  assert.equal(await main(["job", "start", "002-b", "--json"], full), 3);
  const b = board(repo);
  b.jobs[0].stage = "waiting";
  b.jobs[0].waitingFor = "003-x";
  writeFileSync(join(repo, "factory/board.json"), JSON.stringify(b));
  assert.equal(await main(["job", "start", "002-b", "--json"], ctx()), 0);
});

/** Maps the repo to code `hm` in the home's codes.json, as factory would on its first start. @param {string} repo @param {string} home */
function seedCode(repo, home, code = "hm") {
  mkdirSync(join(home, ".config/factory"), { recursive: true });
  writeFileSync(join(home, ".config/factory/codes.json"), JSON.stringify({ [realpathSync(repo)]: code }));
}

test("P4: job start names the lead with the project code and stores that name", async () => {
  const { repo, home, ctx } = await setup();
  seedCode(repo, home);
  await main(["job", "new", "export"], ctx());
  const c = ctx();
  assert.equal(await main(["job", "start", "001-export", "--json"], c), 0);
  const run = c.calls.find((x) => x.cmd === "hc" && x.args[0] === "run")?.args ?? [];
  assert.equal(run[run.indexOf("--name") + 1], "lead-hm001");
  assert.match(run.at(-1) ?? "", /Test terminal: tests-hm001\./);
  assert.equal(board(repo).jobs[0].lead, "lead-hm001");
  assert.equal(json(c).lead, "lead-hm001");
});

test("P4: a resume keeps the job's stored old lead name", async () => {
  const { repo, home, ctx } = await setup();
  seedCode(repo, home);
  await main(["job", "new", "a"], ctx());
  await main(["job", "start", "001-a"], ctx());
  writeFiles(repo, { "factory/board.json": JSON.stringify({ ...board(repo), jobs: [{ ...board(repo).jobs[0], stage: "build", lead: "lead-001" }] }) });
  const c = ctx();
  assert.equal(await main(["job", "start", "001-a", "--json"], c), 0);
  const run = c.calls.find((x) => x.cmd === "hc" && x.args[0] === "run")?.args ?? [];
  assert.equal(run[run.indexOf("--name") + 1], "lead-001");
  assert.match(run.at(-1) ?? "", /Test terminal: tests-001\./);
  assert.equal(board(repo).jobs[0].lead, "lead-001");
});

test("P4: another project's live lead-001 does not block this repo's job 001", async () => {
  const { repo, home, ctx } = await setup();
  seedCode(repo, home);
  await main(["job", "new", "a"], ctx());
  const foreign = JSON.stringify({ terminals: [{ address: "t9", name: "lead-001", cwd: "/other/repo-worktree", state: "live" }] });
  const c = ctx({ responses: { hc: { run: (/** @type {string[]} */ args) => ({ code: 0, stdout: hcRunOutput(args[args.indexOf("--name") + 1]), stderr: "" }),
    ls: { code: 0, stdout: foreign, stderr: "" } } } });
  assert.equal(await main(["job", "start", "001-a", "--json"], c), 0);
  assert.equal(board(repo).jobs[0].lead, "lead-hm001");
});

test("P4: a resumed job with an old lead name is blocked by its own live lead, not by a foreign one", async () => {
  const { repo, home, ctx, wt } = await setup();
  seedCode(repo, home);
  await main(["job", "new", "a"], ctx());
  await main(["job", "start", "001-a"], ctx());
  writeFiles(repo, { "factory/board.json": JSON.stringify({ ...board(repo), jobs: [{ ...board(repo).jobs[0], stage: "build", lead: "lead-001" }] }) });
  const ls = (/** @type {string} */ cwd) => ctx({ responses: { hc: { run: (/** @type {string[]} */ args) => ({ code: 0, stdout: hcRunOutput(args[args.indexOf("--name") + 1]), stderr: "" }),
    ls: { code: 0, stdout: JSON.stringify({ terminals: [{ address: "t9", name: "lead-001", cwd, state: "live" }] }), stderr: "" } } } });
  let c = ls(join(wt, "factory-001-a"));
  assert.equal(await main(["job", "start", "001-a"], c), 3);
  assert.match(c.errors.join(""), /lead-001 is already running/);
  c = ls("/other/repo-worktree");
  assert.equal(await main(["job", "start", "001-a"], c), 0);
});

test("a first start with a preset that has a test-writer stores testWriter; a failed one takes it back", async () => {
  const { repo, home, ctx } = await setup();
  writePresets(home, { presets: { Tested: { harness: "claude", codex: { models: { "test-writer": "gpt-6.3-astra" } } } } });
  await main(["job", "new", "--preset", "Tested", "a"], ctx());
  const failing = ctx({ responses: { hc: { run: { code: 1, stdout: "", stderr: "boom" }, ls: { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" } } } });
  assert.notEqual(await main(["job", "start", "001-a"], failing), 0);
  assert.match(errorOf(failing), /boom/);
  assert.ok(!("testWriter" in board(repo).jobs[0]));
  const c = ctx();
  assert.equal(await main(["job", "start", "001-a"], c), 0, c.errors.join("\n"));
  assert.equal(board(repo).jobs[0].testWriter, true);
  editJob(repo, () => ({ stage: "merged" }));
  await main(["job", "new", "--preset", "Claude Code", "b"], ctx());
  assert.equal(await main(["job", "start", "002-b"], ctx()), 0);
  assert.ok(!("testWriter" in board(repo).jobs[1]));
});
