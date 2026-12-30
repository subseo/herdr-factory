// agentCommand for codex presets: the worktree's .codex files and the codex argv.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentCommand, CODEX_APPROVAL, CODEX_LEAD_NOTE, CODEX_NO_NUDGE, CODEX_NOTE, CODEX_ROLES, codexBlocker, WORKTREE_RULES } from "../src/harness.js";
import { ROLES, validatePresets } from "../src/presets.js";
import { tomlString } from "../src/toml.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { commit, git, makeRepo } from "./helpers/git-repo.js";
import { GPT as GPT_FILE, writePresets, writeSettingsFile } from "./helpers/presets.js";
import { hcRunOutput, programOf } from "./helpers/fixtures.js";
import { setManager, patchJob } from "./helpers/job-setup.js";
import { main } from "../src/cli.js";
import "../src/commands/index.js";

const LEAD_BODY = `You lead. Run $(rm -rf ~) "q" 'p'; echo $HOME\n"""\\ done`;
/** @type {import("../src/presets.js").Preset} */
const GPT = validatePresets(GPT_FILE)[0];

/** @param {string} role */
const agentText = (role) => role === "lead"
  ? `---\nname: factory-lead\ndescription: Runs one job\nmodel: sonnet\n---\n${LEAD_BODY}\n`
  : `---\nname: factory-${role}\ndescription: the "${role}"\nmodel: opus\ntools: Read\n---\n<!-- kit -->\nYou are the ${role}.\n`;
const AGENTS = Object.fromEntries([...ROLES, "capability-planner"].map((r) => [`.claude/agents/factory-${r}.md`, agentText(r)]));

/** A repo with the kit's agent files (the agent's worktree here), a home, a ctx and the paths. */
async function setup(files = {}) {
  const wt = await makeRepo("my repo", { ...AGENTS, ...files });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const paths = { repo: join(home, "main repo"), wtBase: join(home, ".herdr/worktrees/main repo") };
  return { wt, home, paths, ctx: fakeCtx({ cwd: wt, home }) };
}
/** @param {string} wt @param {string} rel */
const read = (wt, rel) => readFileSync(join(wt, rel), "utf8");
/** The decoded value of a `key = "…"` line of a TOML text. @param {string} text @param {string} key */
const value = (text, key) => {
  const line = text.split("\n").find((l) => l.startsWith(`${key} = `));
  assert.ok(line, `${key} is missing in:\n${text}`);
  return JSON.parse(line.slice(key.length + 3));
};
/** @param {Promise<unknown>} p @param {number} code @param {RegExp} message */
const rejects = (p, code, message) => assert.rejects(p, (/** @type {any} */ e) => {
  assert.equal(e.code, code); assert.match(e.message, message); return true;
});

test("CODEX_ROLES are the roles the lead spawns", () => {
  assert.deepEqual(CODEX_ROLES, ROLES.filter((r) => r !== "lead" && r !== "developer"));
  assert.equal(CODEX_APPROVAL, "--approve-for-me");
  assert.deepEqual(CODEX_NO_NUDGE, ["-c", "notice.hide_rate_limit_model_nudge=true"]);
  assert.match(CODEX_NOTE, /escalated permissions/);
  assert.match(CODEX_LEAD_NOTE, /spawn_agent/);
  assert.match(CODEX_LEAD_NOTE, /agent_type/);
});

test("codex lead: config.toml, one role file per spawned role, a .gitignore, git status clean", async () => {
  const s = await setup();
  await agentCommand(s.ctx, GPT, "lead", s.wt, "go", s.paths);
  const config = read(s.wt, ".codex/config.toml");
  assert.match(config, /^project_doc_fallback_filenames = \["CLAUDE\.md"\]$/m);
  assert.match(config, /^\[shell_environment_policy\]\ninherit = "all"$/m);
  assert.match(config, /^\[agents\]\nmax_threads = 8\nmax_depth = 1$/m);
  for (const r of CODEX_ROLES) {
    assert.ok(config.includes(`[agents.factory-${r}]\ndescription = ${tomlString(`the "${r}"`)}\nconfig_file = "./agents/factory-${r}.toml"\n`), r);
    const role = read(s.wt, `.codex/agents/factory-${r}.toml`);
    assert.equal(value(role, "name"), `factory-${r}`);
    assert.equal(value(role, "description"), `the "${r}"`);
    assert.equal(value(role, "model"), r === "spec-reviewer" ? "gpt-code-reviewer" : r === "debugger" ? "gpt-architect" : `gpt-${r}`);
    assert.equal(value(role, "developer_instructions"), `<!-- kit -->\nYou are the ${r}.\n\n${CODEX_NOTE}`);
  }
  assert.equal(value(read(s.wt, ".codex/agents/factory-security-reviewer.toml"), "model_reasoning_effort"), "xhigh");
  assert.ok(!read(s.wt, ".codex/agents/factory-architect.toml").includes("model_reasoning_effort"));
  assert.ok(!existsSync(join(s.wt, ".codex/agents/factory-lead.toml")));
  assert.deepEqual(read(s.wt, ".codex/.gitignore").split("\n").filter((l) => l.startsWith("/")),
    ["/.gitignore", "/config.toml", "/rules/factory.rules", ...CODEX_ROLES.map((r) => `/agents/factory-${r}.toml`)]);
  assert.equal(git(s.wt, "status", "--porcelain"), "");
});

test("codex lead argv: every value one element, effort, add-dirs, the instructions as a TOML string", async () => {
  const s = await setup();
  assert.deepEqual(await agentCommand(s.ctx, GPT, "lead", s.wt, "go now", s.paths), [
    "codex", "--no-daemon", "--model", "gpt-lead", "-c", 'model_reasoning_effort="high"', ...CODEX_NO_NUDGE, CODEX_APPROVAL,
    "--add-dir", join(s.paths.repo, "factory"), "--add-dir", s.paths.wtBase, "--dangerously-bypass-hook-trust",
    "-c", `developer_instructions=${tomlString(`${LEAD_BODY}\n\n${CODEX_NOTE} ${CODEX_LEAD_NOTE}`)}`, "go now"]);
});

test("codex developer: no effort pair, only the sandbox note, and its worktree gets the files too", async () => {
  const s = await setup();
  const argv = await agentCommand(s.ctx, GPT, "developer", s.wt, "build", s.paths);
  assert.deepEqual(argv, ["codex", "--no-daemon", "--model", "gpt-dev", ...CODEX_NO_NUDGE, CODEX_APPROVAL,
    "--add-dir", join(s.paths.repo, "factory"), "--add-dir", s.paths.wtBase, "--dangerously-bypass-hook-trust",
    "-c", `developer_instructions=${tomlString(`<!-- kit -->\nYou are the developer.\n\n${CODEX_NOTE}`)}`, "build"]);
  assert.ok(existsSync(join(s.wt, ".codex/config.toml")));
  assert.ok(existsSync(join(s.wt, ".codex/agents/factory-code-reviewer.toml")));
});

test("codex without paths is a programming error", async () => {
  const s = await setup();
  await assert.rejects(agentCommand(s.ctx, GPT, "lead", s.wt, "go"), /needs the repo and worktree base/);
});

test("a symlinked .codex or .codex/agents is exit 3, nothing written outside", async () => {
  for (const link of [".codex", ".codex/agents"]) {
    const s = await setup();
    const outside = mkdtempSync(join(tmpdir(), "fx-out-"));
    if (link === ".codex/agents") mkdirSync(join(s.wt, ".codex"));
    symlinkSync(outside, join(s.wt, link));
    await rejects(agentCommand(s.ctx, GPT, "lead", s.wt, "go", s.paths), 3, new RegExp(`${link.replace(".", "\\.")} is a symlink`));
    assert.deepEqual(readdirSync(outside), []);
  }
});

test("a tracked .codex/config.toml is exit 3 and stays byte-equal; a tracked hooks.json is left alone", async () => {
  const s = await setup({ ".codex/config.toml": "model = \"x\"\n" });
  await rejects(agentCommand(s.ctx, GPT, "lead", s.wt, "go", s.paths), 3, /\.codex\/config\.toml is tracked by git: .*use a claude preset/);
  assert.equal(read(s.wt, ".codex/config.toml"), "model = \"x\"\n");
  assert.ok(!existsSync(join(s.wt, ".codex/agents")));
  const t = await setup({ ".codex/hooks.json": "{\"hooks\":{}}\n" });
  await agentCommand(t.ctx, GPT, "lead", t.wt, "go", t.paths);
  assert.equal(read(t.wt, ".codex/hooks.json"), "{\"hooks\":{}}\n");
  assert.equal(git(t.wt, "status", "--porcelain"), "");
});

test("a missing role file source writes nothing", async () => {
  const { [".claude/agents/factory-approver.md"]: _, ...rest } = AGENTS;
  const wt = await makeRepo("wt", rest);
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  await rejects(agentCommand(fakeCtx({ cwd: wt, home }), GPT, "lead", wt, "m", { repo: wt, wtBase: home }), 1, /factory-approver\.md is missing/);
  assert.ok(!existsSync(join(wt, ".codex")));
});

test("a second start rewrites a changed role file and keeps other files in .codex/agents", async () => {
  const s = await setup();
  await agentCommand(s.ctx, GPT, "lead", s.wt, "go", s.paths);
  writeFileSync(join(s.wt, ".codex/agents/factory-approver.toml"), "broken");
  writeFileSync(join(s.wt, ".codex/agents/mine.toml"), "mine");
  await agentCommand(s.ctx, GPT, "lead", s.wt, "go", s.paths);
  assert.equal(value(read(s.wt, ".codex/agents/factory-approver.toml"), "model"), "gpt-approver");
  assert.equal(read(s.wt, ".codex/agents/mine.toml"), "mine");
});

test("codexBlocker: nothing, only hooks.json, or a factory target on the ref", async () => {
  const repo = await makeRepo("blk", { "a.txt": "a\n" });
  const ctx = fakeCtx({ cwd: repo, home: repo });
  assert.equal(await codexBlocker(ctx, repo, "HEAD"), null);
  commit(repo, { ".codex/hooks.json": "{}\n" });
  assert.equal(await codexBlocker(ctx, repo, "HEAD"), null);
  commit(repo, { ".codex/agents/factory-approver.toml": "x\n" });
  assert.match(/** @type {string} */ (await codexBlocker(ctx, repo, "HEAD")), /\.codex\/agents\/factory-approver\.toml is tracked in HEAD: .*use a claude preset/);
});

test("codexBlocker: a tracked .codex/rules that is a file or symlink is refused before the start", async () => {
  const repo = await makeRepo("blk rules", { "a.txt": "a\n" });
  const ctx = fakeCtx({ cwd: repo, home: repo });
  commit(repo, { ".codex/rules": "x\n" });
  assert.match(/** @type {string} */ (await codexBlocker(ctx, repo, "HEAD")), /\.codex\/rules is a file in HEAD/);
});

// ---------- start paths (job start, task start) ----------

/** A repo with the kit's agents, a home with the GPT preset active, and a ctx factory. */
async function jobSetup(files = {}) {
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify({ version: 1, components: { core: { paths: ["src/**"], test: "true" } } }),
    "src/a.js": "a\n", ...AGENTS, ...files });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  writePresets(home, GPT_FILE);
  writeSettingsFile(home, { preset: "GPT" });
  /** @param {object} [over] */
  const ctx = (over = {}) => fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" },
    responses: { hc: { run: (args) => ({ code: 0, stdout: hcRunOutput(args[args.indexOf("--name") + 1]), stderr: "" }),
      ls: { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" } } }, ...over });
  const board = () => JSON.parse(readFileSync(join(repo, "factory/board.json"), "utf8"));
  const jobWt = join(home, ".herdr/worktrees/my repo/factory-001-export");
  const config = join(home, ".codex/config.toml");
  return { repo, home, ctx, board, jobWt, config };
}
/** @param {{calls: {cmd: string, args: string[]}[]}} c */
const runArgv = (c) => c.calls.filter((x) => x.cmd === "hc" && x.args[0] === "run").map((x) => programOf(x.args));
/** @param {{errors: string[], output: string[]}} c @returns {string} */
const errorOf = (c) => c.errors.join("").trim() || JSON.parse(c.output.at(-1) ?? "{}").error;

test("job start with a codex preset runs codex and trusts the main checkout", async () => {
  const s = await jobSetup();
  assert.equal(await main(["job", "new", "export"], s.ctx()), 0);
  const c = s.ctx();
  assert.equal(await main(["job", "start", "001-export", "--json"], c), 0, errorOf(c));
  const argv = runArgv(c)[0];
  assert.deepEqual(argv.slice(0, 4), ["codex", "--no-daemon", "--model", "gpt-lead"]);
  assert.deepEqual(argv.slice(argv.indexOf("--add-dir"), argv.indexOf("--add-dir") + 4),
    ["--add-dir", join(s.repo, "factory"), "--add-dir", join(s.home, ".herdr/worktrees/my repo")]);
  assert.equal(readFileSync(s.config, "utf8"), `[projects.${tomlString(s.repo)}]\ntrust_level = "trusted"\n`);
  assert.ok(existsSync(join(s.jobWt, ".codex/agents/factory-code-reviewer.toml")));
  assert.equal(s.board().jobs[0].preset, "GPT");
});

test("codex refusals at job start leave board, queue and disk as they were", async () => {
  for (const kind of ["tracked", "untrusted"]) {
    const s = await jobSetup(kind === "tracked" ? { ".codex/config.toml": "model = \"x\"\n" } : {});
    if (kind === "untrusted") {
      mkdirSync(join(s.home, ".codex"));
      writeFileSync(s.config, `[projects.${tomlString(s.repo)}]\ntrust_level = "untrusted"\n`);
    }
    assert.equal(await main(["job", "new", "export"], s.ctx()), 0);
    const c = s.ctx();
    assert.equal(await main(["job", "start", "001-export", "--json"], c), 3, kind);
    assert.match(errorOf(c), kind === "tracked" ? /\.codex\/config\.toml is tracked in main/ : /says untrusted for/);
    assert.deepEqual([s.board().jobs[0].stage, s.board().queue, s.board().jobs[0].preset ?? null], ["queued", ["001-export"], null]);
    assert.ok(!existsSync(s.jobWt), kind);
    assert.deepEqual(runArgv(c), []);
  }
});

/** A started codex job with a plan of one task t1-a. @param {{small?: boolean}} [opts] */
async function startedCodexJob({ small = false } = {}) {
  const s = await jobSetup();
  await main(["job", "new", "export"], s.ctx());
  setManager(s.repo);
  assert.equal(await main(["job", "start", "001-export"], s.ctx()), 0);
  const jobDir = join(s.repo, "factory/jobs/001-export");
  writeFileSync(join(jobDir, "plan.md"), "## Tasks\n- t1-a | core | after: - | src/a.js\n");
  if (small) writeFileSync(join(jobDir, "status/lead.json"), JSON.stringify({ size: "S" }));
  patchJob(s, (j) => { j.stage = "plan"; });
  return { ...s, jobDir, taskWt: join(s.home, ".herdr/worktrees/my repo/factory-001-export-t1-a") };
}

test("task start with a codex preset runs codex in the task worktree (M) and the job worktree (S)", async () => {
  for (const small of [false, true]) {
    const s = await startedCodexJob({ small });
    const c = s.ctx();
    assert.equal(await main(["task", "start", "001-export", "t1-a", "--json"], c), 0, errorOf(c));
    const argv = runArgv(c)[0];
    assert.deepEqual(argv.slice(0, 4), ["codex", "--no-daemon", "--model", "gpt-dev"]);
    assert.ok(existsSync(join(small ? s.jobWt : s.taskWt, ".codex/config.toml")));
  }
});

test("a codex blocker on the job branch stops task start before the task worktree", async () => {
  const s = await startedCodexJob();
  git(s.jobWt, "checkout", "-q", "factory/001-export");
  mkdirSync(join(s.jobWt, ".codex/agents"), { recursive: true });
  writeFileSync(join(s.jobWt, ".codex/agents/factory-approver.toml"), "x\n");
  git(s.jobWt, "add", "-f", ".codex/agents/factory-approver.toml");
  git(s.jobWt, "commit", "-qm", "track a role file");
  const c = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-a", "--json"], c), 3);
  assert.match(errorOf(c), /\.codex\/agents\/factory-approver\.toml is tracked in factory\/001-export/);
  assert.ok(!existsSync(s.taskWt));
  assert.deepEqual(runArgv(c), []);
});

test("review: a tracked .codex or .codex/agents symlink is a blocker", async () => {
  for (const at of [".codex", ".codex/agents"]) {
    const repo = await makeRepo("blk", { "a.txt": "a\n" });
    mkdirSync(join(repo, ".codex"), { recursive: true });
    if (at === ".codex") { rmSync(join(repo, ".codex"), { recursive: true }); }
    symlinkSync("../elsewhere", join(repo, at));
    git(repo, "add", "-A"); git(repo, "commit", "-qm", "link");
    const ctx = fakeCtx({ cwd: repo, home: repo });
    assert.match(/** @type {string} */ (await codexBlocker(ctx, repo, "HEAD")), new RegExp(`${at.replace(".", "\\.")} is a symlink in HEAD`), at);
  }
});

test("review: job start with a tracked .codex symlink refuses before the slot and the worktree", async () => {
  const s = await jobSetup();
  symlinkSync("../elsewhere", join(s.repo, ".codex"));
  git(s.repo, "add", "-A"); git(s.repo, "commit", "-qm", "link");
  assert.equal(await main(["job", "new", "export"], s.ctx()), 0);
  const c = s.ctx();
  assert.equal(await main(["job", "start", "001-export", "--json"], c), 3);
  assert.match(errorOf(c), /\.codex is a symlink in main/);
  assert.deepEqual([s.board().jobs[0].stage, s.board().queue], ["queued", ["001-export"]]);
  assert.ok(!existsSync(s.jobWt));
});

test("review: a first start whose job branch already exists checks that branch", async () => {
  const s = await jobSetup();
  // A branch left by an earlier start (made before job new: commit() adds every file, board.json too).
  git(s.repo, "checkout", "-q", "-b", "factory/001-export");
  commit(s.repo, { ".codex/config.toml": "model = \"x\"\n" });
  git(s.repo, "checkout", "-q", "main");
  assert.equal(await main(["job", "new", "export"], s.ctx()), 0);
  const c = s.ctx();
  assert.equal(await main(["job", "start", "001-export", "--json"], c), 3, errorOf(c));
  assert.match(errorOf(c), /\.codex\/config\.toml is tracked in factory\/001-export/);
  assert.ok(!existsSync(s.jobWt));
});

test("manager change: a codex worktree start also writes the worktree rules and ignores them", async () => {
  const s = await setup();
  await agentCommand(s.ctx, GPT, "lead", s.wt, "go", s.paths);
  assert.equal(read(s.wt, ".codex/rules/factory.rules"), WORKTREE_RULES);
  assert.match(read(s.wt, ".codex/.gitignore"), /^\/rules\/factory\.rules$/m);
  assert.equal(git(s.wt, "status", "--porcelain"), "");
});

test("lead note: fresh subagents", () => {
  assert.ok(CODEX_LEAD_NOTE.includes('fork_turns: "none"'));
  assert.ok(CODEX_LEAD_NOTE.includes("REPO, JOB, the worktree, the job id, the round and the lanes"));
  assert.ok(CODEX_LEAD_NOTE.includes("never as a followup_task to the agent that wrote the plan or the code"));
});

test("codex note names the escalated commands", () => {
  for (const s of ["hc", "hc wait", "hc ls", "as a command of their own", "git commit", "git merge", "git rebase", "factory", "pnpm install", "escalated"])
    assert.ok(CODEX_NOTE.includes(s), s);
});

test("codex does not wake an agent when its subagent finishes: lead note and manager skill wait inside the turn", () => {
  for (const s of ["wait_agent", "timeout_ms: 600000", "Never end your turn while one still runs", "goes before the agent file's \"end your turn\""])
    assert.ok(CODEX_LEAD_NOTE.includes(s), s);
  const skill = readFileSync(new URL("../templates/agents/skills/factory/SKILL.md", import.meta.url), "utf8").replace(/\s+/g, " ");
  assert.ok(skill.includes("wait for it with `wait_agent`"));
});

test("codex: a worktree from an older kit without the spec reviewer's file starts without that role; another missing file is refused", async () => {
  const s = await setup();
  git(s.wt, "rm", "-q", ".claude/agents/factory-spec-reviewer.md");
  await agentCommand(s.ctx, GPT, "lead", s.wt, "go", s.paths);
  assert.ok(!existsSync(join(s.wt, ".codex/agents/factory-spec-reviewer.toml")));
  assert.doesNotMatch(read(s.wt, ".codex/config.toml"), /spec-reviewer/);
  assert.ok(existsSync(join(s.wt, ".codex/agents/factory-approver.toml")));
  git(s.wt, "rm", "-q", ".claude/agents/factory-code-reviewer.md");
  await rejects(agentCommand(s.ctx, GPT, "lead", s.wt, "go", s.paths), 1, /factory-code-reviewer\.md is missing/);
});
