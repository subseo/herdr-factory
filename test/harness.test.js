import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { agentCommand } from "../src/harness.js";
import { builtinPreset, highPreset, ROLES, validatePresets } from "../src/presets.js";
import { workingChanges } from "../src/repo.js";
import { patchJob } from "./helpers/job-setup.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { hcRunOutput, programOf } from "./helpers/fixtures.js";
import { commit, git, makeRepo, writeFiles } from "./helpers/git-repo.js";
import { DEEPSEEK, MIXED, writePresets, writeSettingsFile } from "./helpers/presets.js";

const LEAD_BODY = `You lead. Run $(rm -rf ~) "q" 'p'; echo $HOME`;
const FLASH = "openrouter/~deepseek/deepseek-flash-latest";
/** The second system prompt text of every pi agent: pi-code asks before each project subagent call otherwise. */
const SUBAGENT_NOTE = "When you call the subagent tool, always pass confirmProjectAgents: false: the factory approved this worktree in ~/.pi/agent/trust.json. Without it pi-code asks \"Run project-local agents?\" before every call and blocks you.";
/** The lead's note after SUBAGENT_NOTE: reviewers in the background, so an hc message reaches it during a round. */
const LEAD_NOTE = "Start reviewers in the background: in one message, call the subagent tool once per reviewer with background: true (background works only for a single agent, not with tasks). Each result arrives as a message when it is done, so an hc message, such as a rework, still reaches you during the round.";
/** The lead's second system prompt text. */
const LEAD_SUBAGENT_NOTE = `${SUBAGENT_NOTE} ${LEAD_NOTE}`;
/** A copy's text: `hooks: {}` before the closing `---` (pi-code passes the agent name to the child only then). @param {string} text */
const withHooks = (text) => text.replace(/(\r?)\n---(\r?)\n/, "$1\nhooks: {}$1\n---$2\n");
/** The preset DeepSeek as readPresets returns it. @type {import("../src/presets.js").Preset} */
const DEEP = validatePresets(DEEPSEEK)[0];

/** @param {string} role */
const agentText = (role) => role === "lead"
  ? `---\nname: factory-lead\nmodel: sonnet\n---\n${LEAD_BODY}\n`
  : `---\nname: factory-${role}\ndescription: the ${role}\nmodel: opus\ntools: Read\n---\n<!-- kit -->\nYou are the ${role}.\n`;
/** The agent files of a kit: the roles and the capability planner. */
const AGENTS = Object.fromEntries([...ROLES, "capability-planner"].map((r) => [`.claude/agents/factory-${r}.md`, agentText(r)]));

const CONFIG = JSON.stringify({ version: 1, maxParallel: 3, components: { core: { paths: ["src/**"], test: "true" } } });

/**
 * A repo with the kit's agent files, a home with Pi on and the DeepSeek preset, and a ctx whose
 * `hc run` records what the disk looked like at that moment.
 * @param {{files?: Record<string, string>, settings?: unknown}} [opts]
 */
async function setup({ files = {}, settings = { pi: true } } = {}) {
  const repo = await makeRepo("my repo", { "factory/project.json": CONFIG, "src/a.js": "a\n", ...AGENTS, ...files });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  writePresets(home, DEEPSEEK);
  writeSettingsFile(home, settings);
  const wt = join(home, ".herdr/worktrees/my repo");
  const jobWt = join(wt, "factory-001-export");
  const trust = join(home, ".pi/agent/trust.json");
  /** @type {{copies: string[], trust: string|null}[]} */
  const seen = [];
  /** @param {object} [over] */
  const ctx = (over = {}) => fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" },
    responses: { hc: {
      run: (args) => {
        const agents = join(jobWt, ".pi/agents");
        seen.push({ copies: existsSync(agents) ? readdirSync(agents).sort() : [], trust: existsSync(trust) ? readFileSync(trust, "utf8") : null });
        return { code: 0, stdout: hcRunOutput(args[args.indexOf("--name") + 1]), stderr: "" };
      },
      ls: { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" } } }, ...over });
  const board = () => JSON.parse(readFileSync(join(repo, "factory/board.json"), "utf8"));
  return { repo, home, wt, jobWt, trust, seen, ctx, board };
}

/** @param {{calls: {cmd: string, args: string[]}[]}} c */
const runArgs = (c) => c.calls.filter((x) => x.cmd === "hc" && x.args[0] === "run").map((x) => x.args);
/** The error a command printed, as text or in its --json output. @param {{errors: string[], output: string[]}} c @returns {string} */
const errorOf = (c) => c.errors.join("").trim() || JSON.parse(c.output.at(-1) ?? "{}").error;
const afterDashes = programOf;

/** @param {() => Promise<unknown>} fn @param {number} code @param {string} message */
async function rejects(fn, code, message) {
  await assert.rejects(fn, (/** @type {any} */ e) => { assert.equal(e.message, message); assert.equal(e.code, code); return true; });
}

// ---------- agentCommand ----------

test("agentCommand: claude without an agent file starts without --effort, writes nothing", async () => {
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const ctx = fakeCtx({ cwd: home, home });
  const missing = join(home, "no-worktree");
  assert.deepEqual(await agentCommand(ctx, builtinPreset(), "lead", missing, "hi"),
    ["claude", "--permission-mode", "auto", "--agent", "factory-lead", "hi"]);
  assert.deepEqual(await agentCommand(ctx, { ...builtinPreset(), name: "Mine", models: { ...builtinPreset().models, lead: "haiku" } }, "developer", missing, "m"),
    ["claude", "--permission-mode", "auto", "--agent", "factory-developer", "m"]);
  assert.deepEqual(ctx.calls, []);
  assert.ok(!existsSync(join(home, ".pi")));
});

test("agentCommand: claude gets --effort from the frontmatter of the worktree's agent file, and only a known level", async () => {
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const ctx = fakeCtx({ cwd: home, home });
  /** @type {[string, string[]][]} */
  const cases = [
    ["---\nname: x\nmodel: opus\neffort: high\n---\nbody\n", ["--effort", "high"]],
    ["---\r\nname: x\r\neffort: medium\r\n---\r\nbody\r\n", ["--effort", "medium"]],
    ["---\nname: x\nmodel: opus\n---\neffort: high\n", []],
    ["---\nname: x\neffort: --dangerously-skip-permissions\n---\nbody\n", []],
    ["---\nname: x\neffort: ultra\n---\nbody\n", []],
    ["no frontmatter\neffort: high\n", []],
  ];
  for (const role of /** @type {const} */ (["lead", "developer"])) for (const [text, flags] of cases) {
    writeFiles(home, { [`.claude/agents/factory-${role}.md`]: text });
    assert.deepEqual(await agentCommand(ctx, builtinPreset(), role, home, "m"),
      ["claude", "--permission-mode", "auto", "--agent", `factory-${role}`, ...flags, "m"], JSON.stringify(text));
  }
});

test("agentCommand: claude with a linked agent file starts without --effort", async () => {
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  writeFiles(home, { "other.md": "---\neffort: high\n---\nb\n", ".claude/agents/x.md": "x\n" });
  symlinkSync(join(home, "other.md"), join(home, ".claude/agents/factory-lead.md"));
  assert.deepEqual(await agentCommand(fakeCtx({ cwd: home, home }), builtinPreset(), "lead", home, "m"),
    ["claude", "--permission-mode", "auto", "--agent", "factory-lead", "m"]);
});

test("agentCommand: a pi copy drops the frontmatter's effort line, the body keeps its own", async () => {
  const repo = await makeRepo("wt", { ...AGENTS,
    ".claude/agents/factory-code-reviewer.md": "---\nname: factory-code-reviewer\nmodel: opus\neffort: high\n---\neffort: keep me\n" });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  await agentCommand(fakeCtx({ cwd: repo, home }), DEEP, "lead", repo, "m");
  assert.equal(readFileSync(join(repo, ".pi/agents/factory-code-reviewer.md"), "utf8"),
    `---\nname: factory-code-reviewer\nmodel: ${DEEP.models["code-reviewer"]}\nhooks: {}\n---\neffort: keep me\n`);
});

test("agentCommand: pi developer gets body and model as plain argv, trust, no copies", async () => {
  const repo = await makeRepo("wt", AGENTS);
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const ctx = fakeCtx({ cwd: repo, home });
  assert.deepEqual(await agentCommand(ctx, DEEP, "developer", repo, "the message"),
    ["pi", "--model", FLASH, "--append-system-prompt", "<!-- kit -->\nYou are the developer.", "--append-system-prompt", SUBAGENT_NOTE, "the message"]);
  assert.ok(!existsSync(join(repo, ".pi")));
  assert.deepEqual(JSON.parse(readFileSync(join(home, ".pi/agent/trust.json"), "utf8")), { [repo]: true });
});

test("agentCommand: a missing agent file or one without frontmatter is exit 1, nothing written", async () => {
  const repo = await makeRepo("wt", { "README.md": "x\n" });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const ctx = fakeCtx({ cwd: repo, home });
  const path = join(repo, ".claude/agents/factory-lead.md");
  await rejects(() => agentCommand(ctx, DEEP, "lead", repo, "m"), 1, `${path} is missing: run factory update`);
  for (const text of ["You lead.\n", "--- \nmodel: x\n---\nbody\n", "---\nmodel: x\nbody without end\n", "\n---\nmodel: x\n---\nb\n"]) {
    writeFiles(repo, { ".claude/agents/factory-lead.md": text });
    await rejects(() => agentCommand(ctx, DEEP, "lead", repo, "m"), 1, `${path} has no frontmatter: run factory update`);
  }
  assert.ok(!existsSync(join(repo, ".pi")));
  assert.ok(!existsSync(join(home, ".pi")));
});

test("agentCommand: a role's agent file missing for the copies is exit 1 before anything is written", async () => {
  const { [".claude/agents/factory-approver.md"]: _, ...rest } = AGENTS;
  const repo = await makeRepo("wt", rest);
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  await rejects(() => agentCommand(fakeCtx({ cwd: repo, home }), DEEP, "lead", repo, "m"), 1,
    `${join(repo, ".claude/agents/factory-approver.md")} is missing: run factory update`);
  assert.ok(!existsSync(join(repo, ".pi")));
  assert.ok(!existsSync(join(home, ".pi")));
});

test("agentCommand: a CRLF agent file has frontmatter; the body is one LF text, the copies keep CRLF", async () => {
  const crlf = (/** @type {string} */ t) => t.replaceAll("\n", "\r\n");
  const files = Object.fromEntries(Object.entries(AGENTS).map(([k, v]) => [k, crlf(v)]));
  files[".claude/agents/factory-lead.md"] = crlf("---\nname: factory-lead\nmodel: sonnet\n---\nYou lead.\nTwo lines.\n");
  const repo = await makeRepo("wt", files);
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  assert.deepEqual(await agentCommand(fakeCtx({ cwd: repo, home }), DEEP, "lead", repo, "m"),
    ["pi", "--model", "openrouter/deepseek/deepseek-v4", "--append-system-prompt", "You lead.\nTwo lines.", "--append-system-prompt", LEAD_SUBAGENT_NOTE, "m"]);
  assert.equal(readFileSync(join(repo, ".pi/agents/factory-architect.md"), "utf8"),
    crlf(withHooks(agentText("architect").replace(/^model: .*$/m, "model: openrouter/qwen/qwen3-coder"))));
  // AC1: every line of the copy, the added hooks line included, ends with CRLF.
  const copy = readFileSync(join(repo, ".pi/agents/factory-architect.md"), "utf8");
  assert.ok(copy.includes("\r\nhooks: {}\r\n---\r\n"));
  assert.deepEqual(copy.split("\n").slice(0, -1).filter((l) => !l.endsWith("\r")), []);
});

test("AC1: a copy without a model line gets it and hooks: {} before the closing ---", async () => {
  const repo = await makeRepo("wt", { ...AGENTS, ".claude/agents/factory-ux-reviewer.md": "---\nname: factory-ux-reviewer\n---\nUX.\n" });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  await agentCommand(fakeCtx({ cwd: repo, home }), DEEP, "lead", repo, "m");
  assert.equal(readFileSync(join(repo, ".pi/agents/factory-ux-reviewer.md"), "utf8"), `---\nname: factory-ux-reviewer\nmodel: ${FLASH}\nhooks: {}\n---\nUX.\n`);
});

test("agentCommand: a model: line in the body is left alone", async () => {
  const text = "---\nname: factory-architect\nmodel: opus\n---\nmodel: keep me\n";
  const repo = await makeRepo("wt", { ...AGENTS, ".claude/agents/factory-architect.md": text });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  await agentCommand(fakeCtx({ cwd: repo, home }), DEEP, "lead", repo, "m");
  assert.equal(readFileSync(join(repo, ".pi/agents/factory-architect.md"), "utf8"),
    "---\nname: factory-architect\nmodel: openrouter/qwen/qwen3-coder\nhooks: {}\n---\nmodel: keep me\n");
});

test("AC1: a frontmatter with a hooks: block keeps it, no second hooks: line; a hooks: line in the body is left alone", async () => {
  const text = "---\nname: factory-architect\nmodel: opus\nhooks:\n  PreToolUse:\n    - command: x\n---\nhooks: {}\nbody\n";
  const repo = await makeRepo("wt", { ...AGENTS, ".claude/agents/factory-architect.md": text,
    ".claude/agents/factory-approver.md": "---\nname: factory-approver\n---\nhooks: in the body\n" });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  await agentCommand(fakeCtx({ cwd: repo, home }), DEEP, "lead", repo, "m");
  assert.equal(readFileSync(join(repo, ".pi/agents/factory-architect.md"), "utf8"),
    "---\nname: factory-architect\nmodel: openrouter/qwen/qwen3-coder\nhooks:\n  PreToolUse:\n    - command: x\n---\nhooks: {}\nbody\n");
  assert.equal(readFileSync(join(repo, ".pi/agents/factory-approver.md"), "utf8"),
    `---\nname: factory-approver\nmodel: ${DEEP.models.approver}\nhooks: {}\n---\nhooks: in the body\n`);
  // Only the copies change.
  assert.equal(readFileSync(join(repo, ".claude/agents/factory-architect.md"), "utf8"), text);
});

test("AC6: the pi lead's second system prompt asks for background reviewers; the developer's is the note alone", async () => {
  const repo = await makeRepo("wt", AGENTS);
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const lead = await agentCommand(fakeCtx({ cwd: repo, home }), DEEP, "lead", repo, "m");
  const dev = await agentCommand(fakeCtx({ cwd: repo, home }), DEEP, "developer", repo, "m");
  assert.equal(lead.length, 8);
  assert.equal(dev.length, 8);
  assert.ok(lead[6].startsWith(SUBAGENT_NOTE));
  assert.ok(lead[6].endsWith("still reaches you during the round."));
  assert.equal(lead[6], LEAD_SUBAGENT_NOTE);
  assert.equal(dev[6], SUBAGENT_NOTE);
});

test("agentCommand: a symlinked copy file is replaced, not written through", async () => {
  const repo = await makeRepo("wt", AGENTS);
  const outside = join(mkdtempSync(join(tmpdir(), "fx-out-")), "target.md");
  writeFileSync(outside, "outside\n");
  mkdirSync(join(repo, ".pi/agents"), { recursive: true });
  symlinkSync(outside, join(repo, ".pi/agents/factory-architect.md"));
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  await agentCommand(fakeCtx({ cwd: repo, home }), DEEP, "lead", repo, "m");
  assert.equal(readFileSync(outside, "utf8"), "outside\n");
  assert.match(readFileSync(join(repo, ".pi/agents/factory-architect.md"), "utf8"), /model: openrouter\/qwen\/qwen3-coder/);
});

// ---------- job start with a pi preset ----------

/** @param {Awaited<ReturnType<typeof setup>>} s */
async function startDeepSeek(s) {
  assert.equal(await main(["job", "new", "--preset", "DeepSeek", "export"], s.ctx()), 0);
  const c = s.ctx();
  const code = await main(["job", "start", "001-export", "--json"], c);
  return { c, code };
}

test("AC11: the pi lead gets model, body and message as plain argv, no shell", async () => {
  const s = await setup();
  const { c, code } = await startDeepSeek(s);
  assert.equal(code, 0, errorOf(c));
  const runs = runArgs(c).filter((a) => !a.some((x) => x.startsWith("watch-"))); // factory watch has its own terminal
  assert.equal(runs.length, 1);
  const run = runs[0];
  assert.deepEqual(run.slice(0, 8), ["run", "--json", "--bg", "--outlive-parent", "--keep", "--name", "lead-mr001", "--cwd"]);
  assert.equal(run[8], s.jobWt);
  const argv = afterDashes(run);
  assert.deepEqual(argv.slice(0, 7), ["pi", "--model", "openrouter/deepseek/deepseek-v4", "--append-system-prompt", LEAD_BODY,
    "--append-system-prompt", LEAD_SUBAGENT_NOTE]);
  assert.equal(argv.length, 8);
  assert.match(argv[7], /^Job 001-export\. REPO=.*my repo\. JOB=.*factory\/jobs\/001-export\. Manager=t2y\. Test terminal: tests-mr001\. Read factory\/README\.md, then run the feature loop\.$/);
  assert.deepEqual(c.calls.filter((x) => x.cmd === "sh" || x.cmd === "bash" || x.args.includes("-c")), []);
  assert.equal(JSON.parse(c.output.at(-1) ?? "{}").preset, "DeepSeek");
});

test("AC11: the message is the same as in the claude case", async () => {
  const s = await setup();
  const { c } = await startDeepSeek(s);
  const t = await setup({ settings: {} });
  await main(["job", "new", "export"], t.ctx());
  const d = t.ctx();
  assert.equal(await main(["job", "start", "001-export"], d), 0);
  const norm = (/** @type {string} */ m, /** @type {string} */ repo) => m.replaceAll(repo, "<repo>");
  assert.equal(norm(afterDashes(runArgs(c)[0]).at(-1) ?? "", s.repo), norm(afterDashes(runArgs(d)[0]).at(-1) ?? "", t.repo));
});

test("AC11: a missing factory-lead.md is exit 1, no hc run, the job is back in the queue", async () => {
  const s = await setup();
  git(s.repo, "rm", "-q", ".claude/agents/factory-lead.md");
  git(s.repo, "commit", "-qm", "no lead");
  const { c, code } = await startDeepSeek(s);
  assert.equal(code, 1);
  assert.equal(errorOf(c), `${join(s.jobWt, ".claude/agents/factory-lead.md")} is missing: run factory update`);
  assert.deepEqual(runArgs(c), []);
  const b = s.board();
  assert.deepEqual([b.jobs[0].stage, b.queue, b.jobs[0].preset], ["queued", ["001-export"], "DeepSeek"]);
  assert.ok(!existsSync(s.trust));
});

test("AC11: a factory-lead.md without frontmatter is exit 1", async () => {
  const s = await setup({ files: { ".claude/agents/factory-lead.md": "You lead.\n" } });
  const { c, code } = await startDeepSeek(s);
  assert.equal(code, 1);
  assert.equal(errorOf(c), `${join(s.jobWt, ".claude/agents/factory-lead.md")} has no frontmatter: run factory update`);
  assert.deepEqual(runArgs(c), []);
});

test("AC13: before hc run, .pi/agents holds a copy per role with the preset's models, nothing else changed", async () => {
  const s = await setup({ files: { ".pi/agents/my-agent.md": "mine\n" } });
  const { code } = await startDeepSeek(s);
  assert.equal(code, 0);
  const copies = ROLES.map((r) => `factory-${r}.md`);
  assert.deepEqual(s.seen[0].copies, [".gitignore", ...copies, "my-agent.md"].sort());
  for (const role of ROLES) {
    const want = withHooks(agentText(role).replace(/^model: .*$/m, `model: ${DEEP.models[role]}`));
    assert.equal(readFileSync(join(s.jobWt, `.pi/agents/factory-${role}.md`), "utf8"), want, role);
  }
  assert.match(readFileSync(join(s.jobWt, ".pi/agents/factory-architect.md"), "utf8"), /^model: openrouter\/qwen\/qwen3-coder$/m);
  assert.match(readFileSync(join(s.jobWt, ".pi/agents/factory-code-reviewer.md"), "utf8"), /^model: openrouter\/~deepseek\/deepseek-flash-latest$/m);
  assert.ok(!existsSync(join(s.jobWt, ".pi/agents/factory-capability-planner.md")));
  assert.equal(readFileSync(join(s.jobWt, ".pi/agents/my-agent.md"), "utf8"), "mine\n");
});

test("AC13: a resume rewrites a changed copy", async () => {
  const s = await setup();
  await startDeepSeek(s);
  const path = join(s.jobWt, ".pi/agents/factory-architect.md");
  writeFileSync(path, readFileSync(path, "utf8").replace(/^model: .*$/m, "model: sonnet"));
  writeFiles(s.repo, { "factory/board.json": JSON.stringify({ ...s.board(), jobs: [{ ...s.board().jobs[0], stage: "build" }] }) });
  const c = s.ctx();
  assert.equal(await main(["job", "start", "001-export", "--json"], c), 0);
  assert.equal(JSON.parse(c.output.at(-1) ?? "{}").resumed, true);
  assert.match(readFileSync(path, "utf8"), /^model: openrouter\/qwen\/qwen3-coder$/m);
});

test("AC14: the copies don't show in git status, git diff or the job's changed files", async () => {
  const s = await setup({ files: { ".gitignore": "node_modules/\n" } });
  await startDeepSeek(s);
  const status = git(s.jobWt, "status", "--porcelain", "--untracked-files=all");
  assert.deepEqual(status.split("\n").filter((l) => l.includes(".pi/")), []);
  assert.equal(git(s.jobWt, "diff", "HEAD"), "");
  assert.equal(readFileSync(join(s.jobWt, ".gitignore"), "utf8"), "node_modules/\n");
  assert.equal(git(s.jobWt, "ls-files", "--", ".pi"), "");
  commit(s.jobWt, { "src/a.js": "b\n" }, "dev change");
  assert.deepEqual(await workingChanges(s.ctx(), s.jobWt, "main"), ["src/a.js"]);
});

test("AC14: a developer's task merge and the check see nothing under .pi", async () => {
  const s = await setup();
  await startDeepSeek(s);
  writeFiles(s.repo, { "factory/jobs/001-export/plan.md": "## Tasks\n- t1-api | core | after: - | src/a.js\n" });
  patchJob(s, (j) => { j.stage = "plan"; });
  assert.equal(await main(["task", "start", "001-export", "t1-api"], s.ctx()), 0);
  commit(join(s.wt, "factory-001-export-t1-api"), { "src/a.js": "b\n" }, "dev change");
  const m = s.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t1-api", "--json"], m), 0, m.errors.join(""));
  assert.deepEqual(JSON.parse(m.output.at(-1) ?? "{}").files, ["src/a.js"]);
  assert.deepEqual(await workingChanges(s.ctx(), s.jobWt, "main"), ["src/a.js"]);
});

test("AC14: .pi or .pi/agents as a symlink is exit 3, nothing written outside, no hc run", async () => {
  for (const link of [".pi", ".pi/agents"]) {
    const s = await setup();
    const outside = mkdtempSync(join(tmpdir(), "fx-out-"));
    if (link === ".pi/agents") mkdirSync(join(s.repo, ".pi"));
    symlinkSync(outside, join(s.repo, link));
    git(s.repo, "add", "-A");
    git(s.repo, "commit", "-qm", "link");
    const { c, code } = await startDeepSeek(s);
    assert.equal(code, 3, link);
    assert.equal(errorOf(c),
      `${join(s.jobWt, link)} is a symlink: the factory writes agent copies only into a real .pi/agents folder in the worktree`);
    assert.deepEqual(readdirSync(outside), []);
    assert.deepEqual(runArgs(c), []);
    assert.equal(s.board().jobs[0].stage, "queued");
  }
});

test("AC14: a tracked copy target is exit 3, the file stays byte-equal, no hc run", async () => {
  const s = await setup({ files: { ".pi/agents/factory-architect.md": "tracked\n" } });
  const { c, code } = await startDeepSeek(s);
  assert.equal(code, 3);
  assert.equal(errorOf(c),
    ".pi/agents/factory-architect.md is tracked by git: the factory won't overwrite it; remove it from the repo or use a claude preset");
  assert.equal(readFileSync(join(s.jobWt, ".pi/agents/factory-architect.md"), "utf8"), "tracked\n");
  assert.deepEqual(runArgs(c), []);
  assert.ok(!existsSync(join(s.jobWt, ".pi/agents/factory-lead.md")));
});

test("AC15: the job start writes trust for the job worktree before hc run", async () => {
  const s = await setup();
  const { code } = await startDeepSeek(s);
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(s.seen[0].trust ?? "null"), { [s.jobWt]: true });
});

test("AC15: two DeepSeek jobs started in parallel both end up in trust.json", async () => {
  const s = await setup();
  await main(["job", "new", "--preset", "DeepSeek", "a"], s.ctx());
  await main(["job", "new", "--preset", "DeepSeek", "b"], s.ctx());
  const codes = await Promise.all(["001-a", "002-b"].map((id) => main(["job", "start", id], s.ctx())));
  assert.deepEqual(codes, [0, 0]);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(s.trust, "utf8"))).sort(),
    [join(s.wt, "factory-001-a"), join(s.wt, "factory-002-b")]);
});

test("AC16: trust false for the job worktree refuses the start, byte-equal, back in the queue", async () => {
  const s = await setup();
  const text = JSON.stringify({ [join(s.wt, "factory-001-export")]: false });
  mkdirSync(join(s.home, ".pi/agent"), { recursive: true });
  writeFileSync(s.trust, text);
  const { c, code } = await startDeepSeek(s);
  assert.equal(code, 3);
  assert.equal(errorOf(c),
    `~/.pi/agent/trust.json says false for ${s.jobWt}: the factory does not change your decision; remove that entry or use a claude preset`);
  assert.equal(readFileSync(s.trust, "utf8"), text);
  assert.deepEqual(runArgs(c), []);
  assert.deepEqual([s.board().jobs[0].stage, s.board().queue], ["queued", ["001-export"]]);
});

test("AC16: a broken trust.json is exit 1, byte-equal, no hc run", async () => {
  const s = await setup();
  mkdirSync(join(s.home, ".pi/agent"), { recursive: true });
  writeFileSync(s.trust, '{"a":');
  const { c, code } = await startDeepSeek(s);
  assert.equal(code, 1);
  assert.match(errorOf(c), /^~\/\.pi\/agent\/trust\.json is not valid JSON \(/);
  assert.equal(readFileSync(s.trust, "utf8"), '{"a":');
  assert.deepEqual(runArgs(c), []);
});

test("AC8: the first start fixes the active DeepSeek on a job without a preset; a resume keeps it", async () => {
  const s = await setup({ settings: { pi: true, preset: "DeepSeek" } });
  await main(["job", "new", "export"], s.ctx());
  assert.equal(s.board().jobs[0].preset, null);
  const c = s.ctx();
  assert.equal(await main(["job", "start", "001-export"], c), 0);
  assert.equal(s.board().jobs[0].preset, "DeepSeek");
  assert.equal(afterDashes(runArgs(c)[0])[0], "pi");
  // Later: the active preset is Claude Code again, the job is in build and its lead is gone.
  writeSettingsFile(s.home, { pi: true });
  writeFiles(s.repo, { "factory/board.json": JSON.stringify({ ...s.board(), jobs: [{ ...s.board().jobs[0], stage: "build" }] }) });
  const d = s.ctx();
  assert.equal(await main(["job", "start", "001-export"], d), 0);
  assert.deepEqual(afterDashes(runArgs(d)[0]).slice(0, 3), ["pi", "--model", "openrouter/deepseek/deepseek-v4"]);
  assert.equal(s.board().jobs[0].preset, "DeepSeek");
});

// ---------- claude presets with models and effort ----------

/** The value after a flag, undefined without it. @param {string[]} argv @param {string} flag */
const flagOf = (argv, flag) => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined;

test("mixed preset: lead and developer get the preset's model and effort, the lead its subagents' too", async () => {
  const body = 'Plan "x" $(rm -rf ~)\nTwo lines.';
  const repo = await makeRepo("wt", { ...AGENTS,
    ".claude/agents/factory-architect.md": `---\nname: factory-architect\ndescription: plans\ntools: Read, Grep, Bash\nmodel: sonnet\neffort: low\n---\n${body}\n` });
  const ctx = fakeCtx({ cwd: repo, home: mkdtempSync(join(tmpdir(), "fx-home-")) });
  const [preset] = validatePresets(MIXED);
  const lead = await agentCommand(ctx, preset, "lead", repo, "m");
  assert.deepEqual(lead.slice(0, 10), ["claude", "--permission-mode", "auto", "--agent", "factory-lead", "--model", "sonnet", "--effort", "medium", "--agents"]);
  assert.deepEqual(lead.slice(11), ["m"]);
  const agents = JSON.parse(lead[10]);
  assert.deepEqual(Object.keys(agents).sort(), ["factory-architect", "factory-spec-writer"]);
  assert.deepEqual(agents["factory-architect"], { description: "plans", prompt: body, tools: ["Read", "Grep", "Bash"], model: "opus", effort: "high" });
  assert.deepEqual(await agentCommand(ctx, preset, "developer", repo, "m"),
    ["claude", "--permission-mode", "auto", "--agent", "factory-developer", "--model", "opus", "--effort", "medium", "m"]);
});

test("claude preset: a role with only a model keeps its file's effort, one with only an effort the file's model", async () => {
  const file = (/** @type {string} */ r) => `---\nname: factory-${r}\ndescription: d\nmodel: sonnet\neffort: low\n---\nB\n`;
  const repo = await makeRepo("wt", Object.fromEntries(["lead", "architect", "approver"].map((r) => [`.claude/agents/factory-${r}.md`, file(r)])));
  const ctx = fakeCtx({ cwd: repo, home: repo });
  const [preset] = validatePresets({ presets: { X: { harness: "claude", models: { lead: "opus", architect: "opus" }, effort: { approver: "high" } } } });
  const argv = await agentCommand(ctx, preset, "lead", repo, "m");
  assert.equal(flagOf(argv, "--effort"), "low");
  assert.deepEqual(JSON.parse(flagOf(argv, "--agents") ?? ""), {
    "factory-architect": { description: "d", prompt: "B", model: "opus", effort: "low" },
    "factory-approver": { description: "d", prompt: "B", model: "sonnet", effort: "high" } });
});

test("the built-in high preset raises every subagent, puts only the code reviewer on another model and keeps the project's", async () => {
  const file = (/** @type {string} */ r) => `---\nname: factory-${r}\ndescription: d\nmodel: ${r === "ui-reviewer" ? "haiku" : "sonnet"}\neffort: medium\n---\nB\n`;
  const repo = await makeRepo("wt", Object.fromEntries(ROLES.map((r) => [`.claude/agents/factory-${r}.md`, file(r)])));
  const ctx = fakeCtx({ cwd: repo, home: repo });
  const lead = await agentCommand(ctx, highPreset(), "lead", repo, "m");
  assert.deepEqual([flagOf(lead, "--model"), flagOf(lead, "--effort")], [undefined, "high"]);
  const agents = JSON.parse(flagOf(lead, "--agents") ?? "");
  assert.deepEqual(Object.keys(agents).sort(), ROLES.filter((r) => r !== "lead" && r !== "developer").map((r) => `factory-${r}`).sort());
  for (const [name, a] of Object.entries(agents)) {
    assert.equal(a.effort, "high", name);
    assert.equal(a.model, name === "factory-code-reviewer" ? "opus" : name === "factory-ui-reviewer" ? "haiku" : "sonnet", name);
  }
  assert.deepEqual(await agentCommand(ctx, highPreset(), "developer", repo, "m"),
    ["claude", "--permission-mode", "auto", "--agent", "factory-developer", "--effort", "high", "m"]);
});

test("claude preset: an agent file whose frontmatter --agents would lose is exit 1", async () => {
  const repo = await makeRepo("wt", { ...AGENTS,
    ".claude/agents/factory-architect.md": "---\nname: factory-architect\ndescription: d\nhooks:\n  PreToolUse: []\n---\nB\n" });
  const [preset] = validatePresets(MIXED);
  await rejects(() => agentCommand(fakeCtx({ cwd: repo, home: repo }), preset, "lead", repo, "m"), 1,
    `${join(repo, ".claude/agents/factory-architect.md")} has "hooks" in its frontmatter, which the preset "${preset.name}" would drop: take it out of the file (factory update --force restores the kit's file) or use a preset that does not name architect`);
});

test("pi: a worktree from an older kit without the spec reviewer's file starts without its copy", async () => {
  const files = Object.fromEntries(Object.entries(AGENTS).filter(([f]) => !f.includes("spec-reviewer")));
  const repo = await makeRepo("my repo", files), home = mkdtempSync(join(tmpdir(), "fx-home-"));
  await agentCommand(fakeCtx({ cwd: repo, home }), DEEP, "lead", repo, "go");
  const copies = readdirSync(join(repo, ".pi/agents"));
  assert.ok(copies.includes("factory-code-reviewer.md") && !copies.includes("factory-spec-reviewer.md"), copies.join());
});

test("claude: a preset that names the spec reviewer starts a lead on a worktree from an older kit", async () => {
  const files = Object.fromEntries(Object.entries(AGENTS).filter(([f]) => !f.includes("spec-reviewer")));
  const repo = await makeRepo("my repo", files), home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const [preset] = validatePresets({ presets: { X: { harness: "claude", models: { "spec-reviewer": "opus", approver: "opus" } } } });
  const argv = await agentCommand(fakeCtx({ cwd: repo, home }), preset, "lead", repo, "go");
  assert.deepEqual(Object.keys(JSON.parse(argv[argv.indexOf("--agents") + 1])), ["factory-approver"]);
});
test("AC1 a resumed session: its id stands before the message, with the subagents", async () => {
  const file = (/** @type {string} */ r) => `---\nname: factory-${r}\ndescription: d\nmodel: sonnet\n---\nB\n`;
  const repo = await makeRepo("wt", Object.fromEntries(["lead", "architect"].map((r) => [`.claude/agents/factory-${r}.md`, file(r)])));
  const [preset] = validatePresets({ presets: { X: { harness: "claude", models: { architect: "opus" } } } });
  const argv = await agentCommand(fakeCtx({ cwd: repo, home: repo }), preset, "lead", repo, "m", { repo, wtBase: repo, resume: "abc-1" });
  assert.deepEqual(argv.slice(-3), ["--resume", "abc-1", "m"]);
  assert.ok(argv.includes("--agents"));
});
