// The manager on codex: its codex files in the main checkout, the rules, factory manager start.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_APPROVAL, CODEX_HEADER, CODEX_NO_NUDGE, MANAGER_CODEX_ROLES, MANAGER_RULES, WORKTREE_RULES, writeManagerCodexFiles } from "../src/harness.js";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { tomlString } from "../src/toml.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { commit, git, makeRepo } from "./helpers/git-repo.js";
import { DEEPSEEK, GPT as GPT_FILE, MIXED, writePresets, writeSettingsFile } from "./helpers/presets.js";

/** @type {import("../src/presets.js").Preset} */
const GPT = { name: "GPT", .../** @type {any} */ (structuredClone(GPT_FILE.presets.GPT)) };
GPT.models.recon = "gpt-recon";
/** @param {string} role */
const agentText = (role) => `---\nname: factory-${role}\ndescription: the "${role}"\nmodel: opus\ntools: Read\n---\n<!-- kit -->\nYou are the ${role}.\n`;
const AGENTS = Object.fromEntries(["designer", "recon", "capability-planner", "spec-reviewer"].map((r) => [`.claude/agents/factory-${r}.md`, agentText(r)]));

async function setup(files = {}) {
  const repo = await makeRepo("main repo", { ...AGENTS, ".codex/hooks.json": "{}\n", ...files });
  return { repo, ctx: fakeCtx({ cwd: repo, home: mkdtempSync(join(tmpdir(), "fx-home-")) }) };
}
/** @param {string} repo @param {string} rel */
const read = (repo, rel) => readFileSync(join(repo, rel), "utf8");
/** @param {Promise<unknown>} p @param {number} code @param {RegExp} message */
const rejects = (p, code, message) => assert.rejects(p, (/** @type {any} */ e) => {
  assert.equal(e.code, code); assert.match(e.message, message); return true;
});

test("MANAGER_CODEX_ROLES are the manager's 3 subagents", () => {
  assert.deepEqual(MANAGER_CODEX_ROLES, ["designer", "recon", "capability-planner"]);
});

test("the manager's codex files: 3 roles with managerModel, rules, env, git status clean", async () => {
  const s = await setup();
  await writeManagerCodexFiles(s.ctx, GPT, s.repo);
  const config = read(s.repo, ".codex/config.toml");
  assert.ok(config.startsWith(CODEX_HEADER));
  assert.match(config, /project_doc_fallback_filenames = \["CLAUDE.md"\]/);
  assert.match(config, /\[shell_environment_policy\]\ninherit = "all"/);
  for (const r of MANAGER_CODEX_ROLES) assert.match(config, new RegExp(`\\[agents\\.factory-${r}\\]\\ndescription = "the \\\\"${r}\\\\""\\nconfig_file = "\\./agents/factory-${r}\\.toml"`));
  assert.doesNotMatch(config, /factory-code-reviewer/);
  // The evening questions of a night run: the agent of the jobs, with its model there.
  assert.match(config, /\[agents\.factory-spec-reviewer\]/);
  assert.match(read(s.repo, ".codex/agents/factory-recon.toml"), /\nmodel = "gpt-recon"\n/);
  // designer has no own model: the lead's model and effort
  const designer = read(s.repo, ".codex/agents/factory-designer.toml");
  assert.match(designer, /\nmodel = "gpt-lead"\nmodel_reasoning_effort = "high"\n/);
  assert.equal(read(s.repo, ".codex/rules/factory.rules"), MANAGER_RULES);
  assert.equal(git(s.repo, "status", "--porcelain"), "");
  // a second start rewrites its own files
  await writeManagerCodexFiles(s.ctx, GPT, s.repo);
});

test("a target the factory did not write (no header) is exit 3 and nothing is written", async () => {
  for (const rel of [".codex/config.toml", ".codex/agents/factory-recon.toml", ".codex/rules/factory.rules"]) {
    const s = await setup();
    mkdirSync(join(s.repo, rel, ".."), { recursive: true });
    writeFileSync(join(s.repo, rel), "model = \"mine\"\n");
    await rejects(writeManagerCodexFiles(s.ctx, GPT, s.repo), 3, new RegExp(`${rel.replaceAll(".", "\\.")} is not the factory's: move it away or remove it`));
    assert.equal(read(s.repo, rel), "model = \"mine\"\n", rel);
    assert.ok(!existsSync(join(s.repo, ".codex/.gitignore")), rel);
  }
});

test("a target that is a folder or cannot be read is exit 3, never replaced", async () => {
  const a = await setup();
  mkdirSync(join(a.repo, ".codex/config.toml"), { recursive: true });
  await rejects(writeManagerCodexFiles(a.ctx, GPT, a.repo), 3, /\.codex\/config\.toml is not the factory's/);
  const b = await setup();
  mkdirSync(join(b.repo, ".codex"), { recursive: true });
  writeFileSync(join(b.repo, ".codex/config.toml"), "model = \"mine\"\n", { mode: 0o000 });
  await rejects(writeManagerCodexFiles(b.ctx, GPT, b.repo), 3, /\.codex\/config\.toml is not the factory's/);
  chmodSync(join(b.repo, ".codex/config.toml"), 0o600);
  assert.equal(read(b.repo, ".codex/config.toml"), "model = \"mine\"\n");
});

test("a symlinked .codex/rules or a tracked target is exit 3", async () => {
  const a = await setup();
  mkdirSync(join(a.repo, "elsewhere"));
  symlinkSync(join(a.repo, "elsewhere"), join(a.repo, ".codex/rules"));
  await rejects(writeManagerCodexFiles(a.ctx, GPT, a.repo), 3, /\.codex\/rules is a symlink/);
  const b = await setup();
  commit(b.repo, { ".codex/rules/factory.rules": `${CODEX_HEADER}x\n` });
  await rejects(writeManagerCodexFiles(b.ctx, GPT, b.repo), 3, /\.codex\/rules\/factory\.rules is tracked/);
});

test("the rules: the manager may run factory, hc and herdr-app, never git push", () => {
  assert.ok(MANAGER_RULES.startsWith(CODEX_HEADER));
  assert.match(MANAGER_RULES, /prefix_rule\(pattern=\["factory"\], decision="allow"/);
  assert.match(MANAGER_RULES, /prefix_rule\(pattern=\["hc"\], decision="allow"/);
  assert.match(MANAGER_RULES, /prefix_rule\(pattern=\["herdr-app", \["do", "ls", "status"\]\], decision="allow"/);
  assert.match(MANAGER_RULES, /prefix_rule\(pattern=\["git", "push"\], decision="forbidden"/);
});

test("the worktree rules: only commands that start no agent-chosen program", () => {
  const allowed = [...WORKTREE_RULES.matchAll(/prefix_rule\(pattern=(\[.*?\]), decision="allow"/g)].map((m) => JSON.parse(m[1]));
  // No factory command: gate, reviewers, go … run git in a worktree, and git runs what its config names
  // (core.fsmonitor) – an agent can point a worktree's .git elsewhere (security review 2026-12-20).
  assert.deepEqual(allowed, [["hc", ["wait", "ls"]]]);
  assert.match(WORKTREE_RULES, /prefix_rule\(pattern=\["git", "push"\], decision="forbidden"/);
});

// ---------- factory manager start ----------

/** A main checkout with the manager's agents, a home with GPT and DeepSeek, the active preset `active`. */
async function startSetup(active = "GPT", files = {}) {
  const s = await setup(files);
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  writePresets(home, { presets: { ...GPT_FILE.presets, ...DEEPSEEK.presets } });
  writeSettingsFile(home, { pi: true, preset: active });
  /** @param {object} [over] */
  const ctx = (over = {}) => fakeCtx({ cwd: s.repo, home, env: { HC_TERMINAL_ID: "t9" }, ...over });
  return { ...s, home, ctx };
}
/** @param {{calls: {cmd: string, args: string[], cwd?: string, interactive?: true, env?: Record<string, string>}[]}} c */
const launched = (c) => c.calls.filter((x) => x.interactive);
/** @param {{errors: string[], output: string[]}} c @returns {string} */
const errorOf = (c) => {
  try { return c.errors.join("").trim() || JSON.parse(c.output.at(-1) || "{}").error || ""; } catch { return c.output.join("\n"); }
};

test("manager start with a codex preset: trust, the manager's files, codex on this terminal", async () => {
  const s = await startSetup();
  const c = s.ctx({ responses: { codex: { interactive: 3 } } });
  assert.equal(await main(["manager", "start"], c), 3, errorOf(c));
  const [run] = launched(c);
  assert.deepEqual(run.args, ["--no-daemon", "--model", "gpt-lead", "-c", `model_reasoning_effort=${tomlString("high")}`, ...CODEX_NO_NUDGE, CODEX_APPROVAL,
    "--add-dir", join(s.home, ".herdr/worktrees/main repo"), "--dangerously-bypass-hook-trust", "$factory"]);
  assert.equal(run.cmd, "codex");
  assert.equal(run.cwd, s.repo);
  assert.equal(launched(c).length, 1);
  assert.match(read(s.home, ".codex/config.toml"), new RegExp(`\\[projects\\.${tomlString(s.repo).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]`));
  assert.ok(existsSync(join(s.repo, ".codex/agents/factory-recon.toml")));
});

test("manager start: --preset picks another preset; a claude preset runs claude /factory and writes no codex files", async () => {
  const s = await startSetup("DeepSeek");
  const c = s.ctx();
  assert.equal(await main(["manager", "start", "--preset", "Claude Code"], c), 0, errorOf(c));
  assert.deepEqual(launched(c).map((x) => [x.cmd, ...x.args]), [["claude", "--model", "opus", "--effort", "medium", "/factory"]]);
  assert.ok(!existsSync(join(s.repo, ".codex/config.toml")));
  const h = s.ctx();
  assert.equal(await main(["manager", "start", "--preset", "Claude Code high"], h), 0, errorOf(h));
  assert.deepEqual(launched(h).map((x) => [x.cmd, ...x.args]), [["claude", "--model", "opus", "--effort", "medium", "/factory"]]);
  const g = s.ctx();
  assert.equal(await main(["manager", "start", "--preset", "GPT"], g), 0, errorOf(g));
  assert.equal(launched(g)[0].cmd, "codex");
});

test("manager start: the project's preset comes before the machine's", async () => {
  const s = await startSetup("GPT");
  mkdirSync(join(s.repo, "factory"), { recursive: true });
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify({ preset: "Claude Code" }));
  const c = s.ctx();
  assert.equal(await main(["manager", "start"], c), 0, errorOf(c));
  assert.equal(launched(c)[0].cmd, "claude");
});

test("manager start: a claude preset's manager model and effort, no --agents", async () => {
  const s = await startSetup();
  writePresets(s.home, MIXED);
  const c = s.ctx();
  assert.equal(await main(["manager", "start", "--preset", "Claude + Codex", "--json"], c), 0, errorOf(c));
  assert.deepEqual(launched(c).map((x) => [x.cmd, ...x.args]), [["claude", "--model", "opus", "--effort", "medium", "/factory"]]);
});

test("manager start: a pi preset, no herdr terminal, a worktree, an unknown preset: refused before anything", async () => {
  const s = await startSetup("DeepSeek");
  const cases = [
    [s.ctx(), [], 2, /the manager runs on claude or codex/],
    [s.ctx({ env: {} }), ["--preset", "GPT"], 2, /runs in a herdr terminal/],
    [s.ctx(), ["--preset", "Nope"], 2, /Nope/],
  ];
  const wt = join(mkdtempSync(join(tmpdir(), "fx-wt-")), "wt");
  git(s.repo, "worktree", "add", "-q", "-b", "w", wt);
  cases.push([s.ctx({ cwd: wt }), ["--preset", "GPT"], 2, /main checkout/]);
  for (const [c, args, code, message] of /** @type {[any, string[], number, RegExp][]} */ (cases)) {
    assert.equal(await main(["manager", "start", ...args, "--json"], c), code, String(message));
    assert.match(errorOf(c), message);
    assert.deepEqual(launched(c), []);
  }
  assert.ok(!existsSync(join(s.repo, ".codex/config.toml")));
  assert.ok(!existsSync(join(s.home, ".codex/config.toml")));
});

test("manager start: a codex file the factory did not write stops it before trust and codex", async () => {
  const s = await startSetup("GPT");
  mkdirSync(join(s.repo, ".codex"), { recursive: true });
  writeFileSync(join(s.repo, ".codex/config.toml"), "model = \"mine\"\n");
  const c = s.ctx();
  assert.equal(await main(["manager", "start", "--json"], c), 3);
  assert.match(errorOf(c), /\.codex\/config\.toml is not the factory's/);
  assert.deepEqual(launched(c), []);
  assert.ok(!existsSync(join(s.home, ".codex/config.toml")), "trust written for a refused start");
  const t = await startSetup("GPT", { ".codex/config.toml": "model = \"mine\"\n" });
  const d = t.ctx();
  assert.equal(await main(["manager", "start", "--json"], d), 3);
  assert.match(errorOf(d), /\.codex\/config\.toml is tracked/);
  assert.ok(!existsSync(join(t.home, ".codex/config.toml")));
});

test("manager start: codex or claude not installed is exit 1 with what to do, before any write", async () => {
  const s = await startSetup("GPT");
  const c = s.ctx({ responses: { codex: { "--version": { code: 127, stdout: "", stderr: "spawn codex ENOENT" } } } });
  assert.equal(await main(["manager", "start", "--json"], c), 1);
  assert.match(errorOf(c), /codex is not installed or does not start: install the Codex CLI, then run factory manager start again/);
  assert.deepEqual(launched(c), []);
  assert.ok(!existsSync(join(s.repo, ".codex/config.toml")));
  assert.ok(!existsSync(join(s.home, ".codex/config.toml")));
  const k = s.ctx({ responses: { claude: { "--version": { code: 127, stdout: "", stderr: "" } } } });
  assert.equal(await main(["manager", "start", "--preset", "Claude Code", "--json"], k), 1);
  assert.match(errorOf(k), /claude is not installed or does not start: install Claude Code/);
});

test("manager start tells the claim which harness it runs on (FACTORY_MANAGER_HARNESS)", async () => {
  const s = await startSetup("GPT");
  const c = s.ctx();
  assert.equal(await main(["manager", "start"], c), 0, errorOf(c));
  assert.deepEqual(launched(c)[0].env, { FACTORY_MANAGER_HARNESS: "codex" });
  const k = s.ctx();
  assert.equal(await main(["manager", "start", "--preset", "Claude Code"], k), 0, errorOf(k));
  assert.deepEqual(launched(k)[0].env, { FACTORY_MANAGER_HARNESS: "claude" });
});

test("factory init installs .agents/skills/factory/SKILL.md and kit.lock.json lists it", async () => {
  const repo = await makeRepo("kit repo", { "package.json": "{}" });
  const c = fakeCtx({ cwd: repo, home: mkdtempSync(join(tmpdir(), "fx-home-")) });
  assert.equal(await main(["init", "--no-mod"], c), 0);
  assert.match(read(repo, ".agents/skills/factory/SKILL.md"), /^---\nname: factory\n/);
  assert.ok(Object.keys(JSON.parse(read(repo, "factory/kit.lock.json")).files).includes(".agents/skills/factory/SKILL.md"));
});

test("codex manager skill: fresh subagents", async () => {
  const repo = await makeRepo("kit repo", { "package.json": "{}" });
  const c = fakeCtx({ cwd: repo, home: mkdtempSync(join(tmpdir(), "fx-home-")) });
  assert.equal(await main(["init", "--no-mod"], c), 0);
  assert.ok(read(repo, ".agents/skills/factory/SKILL.md").includes('`fork_turns: "none"`'));
});
