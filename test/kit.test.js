import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { render, templateVars, kitFiles, TEMPLATES_DIR } from "../src/kit/render.js";
import { applyKit, isKitName } from "../src/kit/apply.js";
import { BOARD_GUARD_HOOK_COMMAND, FACTORY_DENY, hasBoardGuardHook, hasManagerHintHook, MANAGER_HINT_HOOK_COMMAND, hasLogHooks, hasNoPushHook, hasResumeHooks, LOG_EVENTS, LOG_HOOK_COMMAND, mergeSettings,
  RESUME_EVENTS, RESUME_HOOK_COMMAND,
  NO_PUSH_HOOK_COMMAND } from "../src/kit/settings.js";
import { validateConfig } from "../src/config.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { makeRepo } from "./helpers/git-repo.js";
import { factoryError } from "./helpers/assert.js";
import { main } from "../src/cli.js";
import "../src/commands/index.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/templates", import.meta.url));
const vars = templateVars(validateConfig({ version: 1, models: { code: "haiku" } }), "0.1.0");

/** A copy of the fixture templates that a test may change. */
function templates() {
  const dir = join(mkdtempSync(join(tmpdir(), "fx-tpl-")), "templates");
  cpSync(FIXTURE, dir, { recursive: true });
  return dir;
}
const read = (/** @type {string} */ repo, /** @type {string} */ p) => readFileSync(join(repo, p), "utf8");

test("render replaces names and fails on unknown ones, naming all", () => {
  assert.equal(render("{{a}} {{b.c}}", { a: "1", "b.c": "2" }), "1 2");
  assert.throws(() => render("{{x}} {{y.z}}", {}), factoryError(/unknown template values: x, y\.z/));
});

test("templateVars: default models, overrides, version, main branch", () => {
  assert.equal(vars["model.code"], "haiku");
  assert.equal(vars["model.lead"], "sonnet");
  assert.equal(vars.kitVersion, "0.1.0");
  assert.equal(vars.mainBranch, "main");
});

test("templateVars: default efforts, also when only models are overridden; effort overrides one role", () => {
  assert.equal(vars["effort.code"], "medium");
  assert.equal(vars["effort.security"], "high");
  const own = templateVars(validateConfig({ version: 1, effort: { code: "high" } }), "0.1.0");
  assert.equal(own["effort.code"], "high");
  assert.equal(own["effort.lead"], "medium");
});

test("AC13 templateVars: the designer model is opus by default, models.designer overrides it", () => {
  assert.equal(templateVars(validateConfig({ version: 1 }), "0.1.0")["model.designer"], "opus");
  assert.equal(templateVars(validateConfig({ version: 1, models: { designer: "sonnet" } }), "0.1.0")["model.designer"], "sonnet");
});

test("AC42 factory init installs every file beside SKILL.md that SKILL.md names", async () => {
  const repo = await makeRepo("init repo", { "package.json": "{}" });
  const ctx = fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.equal(await main(["init", "--no-mod"], ctx), 0);
  const skill = read(repo, ".claude/skills/factory/SKILL.md");
  const named = [...new Set([...skill.matchAll(/\.claude\/skills\/factory\/([\w.-]+)/g)].map((m) => m[1]))];
  for (const f of ["capabilities.md", "review-jobs.md", "design-check.md", "triage.md", "pick-job.md", "name.md", "setup.md", "intake.md"])
    assert.ok(named.includes(f), `SKILL.md names ${f}`);
  for (const f of named) assert.ok(existsSync(join(repo, ".claude/skills/factory", f)), `installed: ${f}`);
});

test("kitFiles maps claude/ to .claude/ and factory/gitignore to factory/.gitignore", async () => {
  assert.deepEqual((await kitFiles(FIXTURE)).map((f) => f.dest).sort(),
    [".claude/agents/factory-x.md", "factory/.gitignore", "factory/README.md"]);
});

test("first apply creates everything and a lock, the second changes nothing", async () => {
  const repo = await makeRepo();
  const ctx = fakeCtx({ cwd: repo });
  const first = await applyKit(ctx, repo, { templatesDir: FIXTURE, vars });
  assert.equal(first.created.length, 3);
  assert.match(read(repo, ".claude/agents/factory-x.md"), /model: haiku\neffort: medium\n---\nKit 0\.1\.0 on main\./);
  const lock = JSON.parse(read(repo, "factory/kit.lock.json"));
  assert.equal(lock.kitVersion, "0.1.0");
  assert.equal(Object.keys(lock.files).length, 3);
  const second = await applyKit(ctx, repo, { templatesDir: FIXTURE, vars });
  assert.deepEqual([second.created, second.updated, second.unchanged.length], [[], [], 3]);
});

test("a changed template updates an untouched file", async () => {
  const repo = await makeRepo();
  const ctx = fakeCtx({ cwd: repo });
  const tpl = templates();
  await applyKit(ctx, repo, { templatesDir: tpl, vars });
  writeFileSync(join(tpl, "factory/README.md"), "Read me, v2.\n");
  const r = await applyKit(ctx, repo, { templatesDir: tpl, vars });
  assert.deepEqual(r.updated, ["factory/README.md"]);
  assert.equal(read(repo, "factory/README.md"), "Read me, v2.\n");
});

test("a hand-edited file is never overwritten: .kit-new beside it, a conflict", async () => {
  const repo = await makeRepo();
  const ctx = fakeCtx({ cwd: repo });
  const tpl = templates();
  await applyKit(ctx, repo, { templatesDir: tpl, vars });
  writeFileSync(join(repo, "factory/README.md"), "my own words\n");
  writeFileSync(join(tpl, "factory/README.md"), "Read me, v2.\n");
  const r = await applyKit(ctx, repo, { templatesDir: tpl, vars });
  assert.deepEqual(r.conflicts, [{ path: "factory/README.md", newPath: "factory/README.md.kit-new" }]);
  assert.equal(read(repo, "factory/README.md"), "my own words\n");
  assert.equal(read(repo, "factory/README.md.kit-new"), "Read me, v2.\n");
  const forced = await applyKit(ctx, repo, { templatesDir: tpl, vars, force: true });
  assert.deepEqual(forced.updated, ["factory/README.md"]);
  assert.equal(read(repo, "factory/README.md"), "Read me, v2.\n");
});

test("after the human merges a .kit-new by hand and removes it, the next update is quiet until the kit changes again", async () => {
  const repo = await makeRepo();
  const ctx = fakeCtx({ cwd: repo });
  const tpl = templates();
  await applyKit(ctx, repo, { templatesDir: tpl, vars });
  writeFileSync(join(repo, "factory/README.md"), "my own words\n");
  writeFileSync(join(tpl, "factory/README.md"), "Read me, v2.\n");
  assert.equal((await applyKit(ctx, repo, { templatesDir: tpl, vars })).conflicts.length, 1);
  // Not merged yet: the .kit-new is still there, the conflict stays.
  assert.equal((await applyKit(ctx, repo, { templatesDir: tpl, vars })).conflicts.length, 1);
  writeFileSync(join(repo, "factory/README.md"), "my own words\nRead me, v2.\n");
  rmSync(join(repo, "factory/README.md.kit-new"));
  const quiet = await applyKit(ctx, repo, { templatesDir: tpl, vars });
  assert.deepEqual(quiet.conflicts, []);
  assert.ok(quiet.unchanged.includes("factory/README.md"));
  assert.equal(existsSync(join(repo, "factory/README.md.kit-new")), false);
  assert.equal((await applyKit(ctx, repo, { templatesDir: tpl, vars })).conflicts.length, 0);
  writeFileSync(join(tpl, "factory/README.md"), "Read me, v3.\n");
  const v3 = await applyKit(ctx, repo, { templatesDir: tpl, vars });
  assert.deepEqual(v3.conflicts, [{ path: "factory/README.md", newPath: "factory/README.md.kit-new" }]);
  assert.equal(read(repo, "factory/README.md"), "my own words\nRead me, v2.\n");
});

test("a file that exists before the first apply counts as hand-made", async () => {
  const repo = await makeRepo("r", { "factory/README.md": "sourdough's own\n" });
  const r = await applyKit(fakeCtx({ cwd: repo }), repo, { templatesDir: FIXTURE, vars });
  assert.deepEqual(r.conflicts.map((c) => c.path), ["factory/README.md"]);
  assert.equal(read(repo, "factory/README.md"), "sourdough's own\n");
});

test("dryRun writes nothing", async () => {
  const repo = await makeRepo();
  const r = await applyKit(fakeCtx({ cwd: repo }), repo, { templatesDir: FIXTURE, vars, dryRun: true });
  assert.equal(r.created.length, 3);
  assert.equal(existsSync(join(repo, "factory")), false);
});

test("a template that is gone removes its untouched file", async () => {
  const repo = await makeRepo();
  const ctx = fakeCtx({ cwd: repo });
  const tpl = templates();
  await applyKit(ctx, repo, { templatesDir: tpl, vars });
  rmSync(join(tpl, "claude"), { recursive: true });
  const r = await applyKit(ctx, repo, { templatesDir: tpl, vars });
  assert.deepEqual(r.removed, [".claude/agents/factory-x.md"]);
  assert.equal(existsSync(join(repo, ".claude/agents/factory-x.md")), false);
  assert.equal(Object.keys(JSON.parse(read(repo, "factory/kit.lock.json")).files).length, 2);
});

test("a lock entry that is not a kit file name, or behind a linked folder, is never removed", async () => {
  const repo = await makeRepo();
  const ctx = fakeCtx({ cwd: repo });
  await applyKit(ctx, repo, { templatesDir: FIXTURE, vars });
  const outside = mkdtempSync(join(tmpdir(), "fx-outside-"));
  const secret = "secret\n";
  writeFileSync(join(outside, "key.txt"), secret);
  writeFileSync(join(repo, ".env"), secret);
  writeFileSync(join(repo, "factory/board.json"), secret);
  mkdirSync(join(repo, ".claude"), { recursive: true });
  writeFileSync(join(repo, ".claude/settings.local.json"), secret);
  symlinkSync(outside, join(repo, "factory/linked"));
  const hash = createHash("sha256").update(secret).digest("hex");
  const lockPath = join(repo, "factory/kit.lock.json");
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  const rel = relative(repo, join(outside, "key.txt"));
  Object.assign(lock.files, { [rel]: hash, [join(outside, "key.txt")]: hash, ".env": hash, "factory/linked/key.txt": hash,
    "factory/../.env": hash, "factory/board.json": hash, ".claude/settings.local.json": hash });
  writeFileSync(lockPath, JSON.stringify(lock));
  for (const force of [false, true]) {
    const r = await applyKit(ctx, repo, { templatesDir: FIXTURE, vars, force });
    assert.deepEqual(r.removed, []);
    assert.ok(existsSync(join(outside, "key.txt")));
    assert.ok(existsSync(join(repo, ".env")));
    assert.ok(existsSync(join(repo, "factory/board.json")));
    assert.ok(existsSync(join(repo, ".claude/settings.local.json")));
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(lockPath, "utf8")).files).sort(),
      [".claude/agents/factory-x.md", "factory/.gitignore", "factory/README.md"]);
    writeFileSync(lockPath, JSON.stringify(lock));
  }
});

test("every file the kit ships has a kit file name, so factory update can remove it once it is dropped", async () => {
  const outside = (await kitFiles(TEMPLATES_DIR)).map((f) => f.dest).filter((d) => !isKitName(d));
  assert.deepEqual(outside, []);
});

test("AC8 mergeSettings adds the resume hook once per event, after the user's own", () => {
  const user = { hooks: [{ type: "command", command: "echo hi" }] };
  const once = mergeSettings({ hooks: { SessionStart: [user] } }, { repo: "/r", wtBase: "/w/r" });
  const entry = { hooks: [{ type: "command", command: RESUME_HOOK_COMMAND, timeout: 10 }] };
  assert.deepEqual(once.hooks.SessionStart[0], user);
  assert.deepEqual(once.hooks.SessionStart.at(-1), entry);
  const twice = mergeSettings(once, { repo: "/r", wtBase: "/w/r" });
  assert.deepEqual(RESUME_EVENTS, ["SessionStart", "SessionEnd"]);
  for (const event of RESUME_EVENTS)
    assert.equal(twice.hooks[event].filter((/** @type {any} */ e) => e.hooks.some((/** @type {any} */ h) => h.command === RESUME_HOOK_COMMAND)).length, 1, event);
  assert.ok(hasResumeHooks(twice));
  assert.ok(!hasResumeHooks({}));
});

test("mergeSettings adds the log hooks once and keeps foreign hooks", () => {
  const foreign = { hooks: [{ type: "command", command: "say done" }] };
  const mine = { hooks: { Stop: [foreign] } };
  const once = mergeSettings(mine, { repo: "/r", wtBase: "/w/r" });
  assert.deepEqual(mergeSettings(once, { repo: "/r", wtBase: "/w/r" }), once);
  assert.deepEqual(once.hooks.Stop[0], foreign);
  assert.deepEqual(once.hooks.Stop[1].hooks[0], { type: "command", command: LOG_HOOK_COMMAND, timeout: 10 });
  for (const event of LOG_EVENTS)
    assert.equal(once.hooks[event].filter((/** @type {any} */ e) => e.hooks.some((/** @type {any} */ h) => h.command === LOG_HOOK_COMMAND)).length, 1, event);
  assert.ok(hasLogHooks(once));
  assert.ok(!hasLogHooks({}));
  assert.deepEqual(mine, { hooks: { Stop: [foreign] } }, "the input is not changed");
});

test("mergeSettings adds the factory's rules once and keeps the user's", () => {
  const mine = { permissions: { defaultMode: "acceptEdits", allow: ["Bash(cargo *)", "Bash(git *)"] }, model: "opus" };
  const once = mergeSettings(mine, { repo: "/r", wtBase: "/w/r" });
  const twice = mergeSettings(once, { repo: "/r", wtBase: "/w/r" });
  assert.deepEqual(twice, once);
  assert.equal(once.permissions.defaultMode, "acceptEdits");
  assert.equal(once.model, "opus");
  assert.deepEqual(once.permissions.allow.slice(0, 3), ["Bash(cargo *)", "Bash(git *)", "Bash(factory *)"]);
  assert.ok(once.permissions.deny.includes("Bash(git push *)"));
  assert.equal("additionalDirectories" in once.permissions, false, "a path of this machine stays out of the committed file");
  assert.equal(mine.permissions.allow.length, 2, "the input is not changed");
});

test("AC21 mergeSettings adds the no-push PreToolUse hook once, after the user's entries", () => {
  const foreign = { matcher: "Edit", hooks: [{ type: "command", command: "lint" }] };
  const mine = { hooks: { PreToolUse: [foreign] }, permissions: { deny: ["Bash(rm -rf *)"] } };
  const once = mergeSettings(mine, { repo: "/r", wtBase: "/w/r" });
  assert.deepEqual(mergeSettings(once, { repo: "/r", wtBase: "/w/r" }), once);
  assert.deepEqual(once.hooks.PreToolUse.slice(0, 2), [foreign,
    { matcher: "Bash", hooks: [{ type: "command", command: NO_PUSH_HOOK_COMMAND, timeout: 10 }] }]);
  assert.equal(NO_PUSH_HOOK_COMMAND, 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/factory-no-push.mjs"');
  assert.deepEqual(once.permissions.deny, ["Bash(rm -rf *)", ...FACTORY_DENY]);
  assert.ok(hasNoPushHook(once));
  assert.ok(!hasNoPushHook(mine));
  assert.ok(!hasNoPushHook({}));
  assert.deepEqual(mine.hooks.PreToolUse, [foreign], "the input is not changed");
});

test("AC17 mergeSettings adds the board guard PreToolUse hook once, after the no-push hook", () => {
  const user = { matcher: "Write", hooks: [{ type: "command", command: "my-check" }] };
  const mine = { hooks: { PreToolUse: [user] } };
  const once = mergeSettings(mine, { repo: "/r", wtBase: "/w/r" });
  const twice = mergeSettings(once, { repo: "/r", wtBase: "/w/r" });
  assert.equal(BOARD_GUARD_HOOK_COMMAND, 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/factory-board-guard.mjs"');
  assert.deepEqual(twice.hooks.PreToolUse, [user,
    { matcher: "Bash", hooks: [{ type: "command", command: NO_PUSH_HOOK_COMMAND, timeout: 10 }] },
    { matcher: "Write|Edit|MultiEdit|NotebookEdit", hooks: [{ type: "command", command: BOARD_GUARD_HOOK_COMMAND, timeout: 10 }] }]);
  assert.ok(hasBoardGuardHook(twice));
  assert.ok(!hasBoardGuardHook({}));
  assert.ok(!hasBoardGuardHook(mine));
});

test("AC17 an existing entry that runs the board guard counts as present", () => {
  const own = { matcher: "Write", hooks: [{ type: "command", command: BOARD_GUARD_HOOK_COMMAND }] };
  const merged = mergeSettings({ hooks: { PreToolUse: [own] } }, { repo: "/r", wtBase: "/w/r" });
  assert.equal(merged.hooks.PreToolUse.filter((/** @type {any} */ e) => JSON.stringify(e).includes("factory-board-guard.mjs")).length, 1);
  assert.deepEqual(merged.hooks.PreToolUse[0], own);
});

test("P10 mergeSettings adds the manager hint SessionStart hook once", () => {
  const once = mergeSettings({}, { repo: "/r", wtBase: "/w/r" });
  const twice = mergeSettings(once, { repo: "/r", wtBase: "/w/r" });
  assert.equal(MANAGER_HINT_HOOK_COMMAND, 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/factory-manager-hint.mjs"');
  assert.equal(twice.hooks.SessionStart.filter((/** @type {any} */ e) => JSON.stringify(e).includes("factory-manager-hint.mjs")).length, 1);
  assert.ok(hasManagerHintHook(twice));
  assert.ok(!hasManagerHintHook({}));
  assert.deepEqual(twice.hooks.SessionStart.at(-1).hooks[0].command, RESUME_HOOK_COMMAND);
});
