import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { addBareRemote, makeRepo, git, writeFiles } from "./helpers/git-repo.js";
import { guardPushes } from "../src/push-guard.js";
import { DESIGN_HINT, RESUME_HINT } from "../src/commands/doctor.js";
import { CODEX_HEADER } from "../src/harness.js";
import { hasResumeHooks } from "../src/kit/settings.js";
import { existsSync } from "node:fs";
import { DEEPSEEK, GPT, writePresets, MIXED } from "./helpers/presets.js";
import { readFileSync, realpathSync, rmSync } from "node:fs";

/** A repo after factory init, committed. */
async function initialized() {
  const repo = await makeRepo("my repo", { "package.json": JSON.stringify({ scripts: { test: "x" } }), "pnpm-lock.yaml": "" });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  await main(["init", "--no-mod"], fakeCtx({ cwd: repo, home }));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "factory");
  return { repo, home };
}
const failing = (/** @type {{output: string[]}} */ c) =>
  JSON.parse(c.output.at(-1) ?? "{}").checks.filter((/** @type {any} */ x) => !x.ok).map((/** @type {any} */ x) => x.name);

test("all green in a herdr terminal, in a trusted repo, with everything committed", async () => {
  const { repo, home } = await initialized();
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }));
  const c = fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" } });
  assert.equal(await main(["doctor", "--json"], c), 0);
  assert.deepEqual(failing(c), []);
});

test("brief AC8 a big architecture.md is a hint with its biggest sections, from 60 KB on, and no failure", async () => {
  const { repo, home } = await initialized();
  const hints = async (/** @type {string} */ text) => {
    writeFileSync(join(repo, "factory/architecture.md"), text);
    const c = fakeCtx({ cwd: repo, home, env: {} });
    const code = await main(["doctor", "--json"], c), out = JSON.parse(c.output.at(-1) ?? "{}");
    return { code, failing: failing(c), big: out.hints.filter((/** @type {string} */ h) => h.includes("architecture.md has")) };
  };
  const text = (/** @type {number} */ n) => `# A\n\n## Stack\nx\n\n## Patterns \u001b[2J\n${"y".repeat(n)}\n\n## Design\n${"z".repeat(5000)}\n`;
  const exact = 60 * 1024 - Buffer.byteLength(text(0));
  assert.deepEqual([(await hints(text(exact - 1))).big.length, (await hints(text(exact))).big.length], [0, 1]);
  const small = await hints(text(50 * 1024)), big = await hints(text(60 * 1024));
  assert.deepEqual([small.big, big.code, big.failing], [[], small.code, small.failing]);
  assert.deepEqual(big.big, ["hint: factory/architecture.md has 65 KB, its biggest sections are Patterns [2J (60 KB), Design (5 KB): every job reads its titles. Ask the manager to move "
    + "what concerns one component into factory/components/<c>.md"]);
});

test("outside herdr, untrusted, uncommitted: exit 3 with hints", async () => {
  const { repo, home } = await initialized();
  writeFileSync(join(repo, "factory/architecture.md"), "changed");
  const c = fakeCtx({ cwd: repo, home, env: {} });
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.deepEqual(failing(c), ["herdr terminal", "trusted", "committed"]);
  const hints = JSON.parse(c.output.at(-1) ?? "{}").checks.filter((/** @type {any} */ x) => !x.ok).map((/** @type {any} */ x) => x.hint).join("\n");
  assert.match(hints, /factory\/architecture\.md/);
  assert.match(hints, /accept the trust dialog/);
});

test("doctor in a repo without commits fails \"committed\" with a hint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-new-"));
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  await main(["init", "--no-mod"], fakeCtx({ cwd: dir, home }));
  const c = fakeCtx({ cwd: dir, home, env: { HC_TERMINAL_ID: "t2y" } });
  assert.equal(await main(["doctor", "--json"], c), 3);
  const committed = JSON.parse(c.output.at(-1) ?? "{}").checks.find((/** @type {any} */ x) => x.name === "committed");
  assert.match(committed.hint, /no commit yet/);
});

test("an untracked capability document or later.md does not fail the committed check", async () => {
  const { repo, home } = await initialized();
  mkdirSync(join(repo, "factory/capabilities"), { recursive: true });
  writeFileSync(join(repo, "factory/capabilities/cap-x.md"), "# X\n");
  // factory triage later leaves both files for the next merge commit.
  writeFileSync(join(repo, "factory/later.md"), "# Later\n");
  const c = fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" } });
  await main(["doctor", "--json"], c);
  assert.ok(!failing(c).includes("committed"));
});

test("an untracked brief does not fail the committed check", async () => {
  const { repo, home } = await initialized();
  mkdirSync(join(repo, "factory/briefs"), { recursive: true });
  writeFileSync(join(repo, "factory/briefs/x.md"), "# Brief: X\n");
  const c = fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" } });
  await main(["doctor", "--json"], c);
  assert.ok(!failing(c).includes("committed"));
});

test("a committed brief with uncommitted changes fails the committed check and is named", async () => {
  const { repo, home } = await initialized();
  mkdirSync(join(repo, "factory/briefs"), { recursive: true });
  writeFileSync(join(repo, "factory/briefs/x.md"), "# Brief: X\n");
  writeFileSync(join(repo, "factory/briefs/new.md"), "# Brief: New\n");
  git(repo, "add", "factory/briefs/x.md");
  git(repo, "commit", "-q", "-m", "brief");
  writeFileSync(join(repo, "factory/briefs/x.md"), "# Brief: X, changed\n");
  const c = fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" } });
  await main(["doctor", "--json"], c);
  const committed = JSON.parse(c.output.at(-1) ?? "{}").checks.find((/** @type {any} */ x) => x.name === "committed");
  assert.equal(committed.ok, false);
  assert.match(committed.hint, /factory\/briefs\/x\.md/);
  assert.doesNotMatch(committed.hint, /new\.md/);
});

const HINT = "hint: run factory settings to choose Claude only or Claude + Pi";
/** @param {string} home @param {object} settings */
function writeSettings(home, settings) {
  mkdirSync(join(home, ".config/factory"), { recursive: true });
  writeFileSync(join(home, ".config/factory/settings.json"), JSON.stringify(settings));
}
/** A doctor ctx in a repo where every other check passes.
 *  @param {object|undefined} settings @param {Record<string, any>} [pi]
 *  @param {{gitVersion?: string, hc?: Record<string, any>}} [opts] fake `git --version`, hc answers */
async function greenRepo(settings, pi = {}, { gitVersion, hc } = {}) {
  const { repo, home } = await initialized();
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }));
  if (settings) writeSettings(home, settings);
  return fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" }, gitVersion, responses: hc ? { pi, hc } : { pi } });
}
const piCalls = (/** @type {{calls: {cmd: string, cwd?: string}[]}} */ c) => c.calls.filter((x) => x.cmd === "pi");
const check = (/** @type {{output: string[]}} */ c, /** @type {string} */ name) =>
  JSON.parse(c.output.at(-1) ?? "{}").checks.find((/** @type {any} */ x) => x.name === name);

test("AC9 doctor shows the settings hint without a choice and stays green", async () => {
  const c = await greenRepo(undefined);
  assert.equal(await main(["doctor", "--json"], c), 0);
  assert.deepEqual(hintsOf(c), [HINT]);
  assert.deepEqual(failing(c), []);
  assert.deepEqual(piCalls(c), []);
});

test("AC9 doctor prints the hint as its own line after the checks", async () => {
  const c = await greenRepo(undefined);
  assert.equal(await main(["doctor"], c), 0);
  assert.ok(c.output.join("\n").split("\n").includes(HINT));
});

test("AC9 doctor shows no hint once a choice is made", async () => {
  const c = await greenRepo({ pi: false });
  assert.equal(await main(["doctor"], c), 0);
  assert.doesNotMatch(c.output.join("\n"), /hint: run factory settings/);
  assert.deepEqual(piCalls(c), []);
});

test("AC9 a broken settings file is the hint and does not fail doctor", async () => {
  const { repo, home } = await initialized();
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }));
  mkdirSync(join(home, ".config/factory"), { recursive: true });
  writeFileSync(join(home, ".config/factory/settings.json"), "{not json");
  const c = fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" } });
  assert.equal(await main(["doctor", "--json"], c), 0);
  assert.match(JSON.parse(c.output.at(-1) ?? "{}").hints.join("\n"), /is not valid JSON.*fix or delete it/);
});

const PI_CODE_LISTED = { code: 0, stdout: "User packages:\n  npm:pi-code@1.10.3\n", stderr: "" };

test("AC10 doctor checks pi and pi-code while Pi is on", async () => {
  const c = await greenRepo({ pi: true }, { "--version": { code: 0, stdout: "1.8.0", stderr: "" }, list: PI_CODE_LISTED });
  assert.equal(await main(["doctor", "--json"], c), 0);
  assert.equal(check(c, "pi").ok, true);
  assert.equal(check(c, "pi-code").ok, true);
  assert.ok(piCalls(c).every((x) => x.cwd === c.home));
});

test("AC10 doctor fails pi-code when pi does not list it", async () => {
  const c = await greenRepo({ pi: true }, { list: { code: 0, stdout: "No packages installed.\n", stderr: "" } });
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.deepEqual(failing(c), ["pi-code"]);
  assert.match(check(c, "pi-code").hint, /factory settings --pi on/);
});

test("AC10 doctor fails pi when pi is not installed", async () => {
  const c = await greenRepo({ pi: true }, { "--version": { code: 127, stdout: "", stderr: "" } });
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.ok(failing(c).includes("pi"));
  assert.ok(check(c, "pi").hint.includes("https://pi.dev/install.sh"));
  assert.equal(check(c, "pi-code"), undefined);
});

test("AC10 doctor runs no pi with Pi off", async () => {
  const c = await greenRepo({ pi: false });
  await main(["doctor"], c);
  assert.deepEqual(piCalls(c), []);
});

// Presets (job 002) AC18, and AC21's no-push check.
test("presets AC18 the preset check is ok without presets.json and runs no pi", async () => {
  const c = await greenRepo({ pi: false });
  assert.equal(await main(["doctor", "--json"], c), 0);
  assert.equal(check(c, "preset").ok, true);
  assert.deepEqual(piCalls(c), []);
});

test("presets AC18 the preset check is ok with no settings at all", async () => {
  const c = await greenRepo(undefined);
  assert.equal(await main(["doctor", "--json"], c), 0);
  assert.equal(check(c, "preset").ok, true);
});

test("presets AC18 an active preset that is gone fails", async () => {
  const c = await greenRepo({ pi: true, preset: "Gone" }, { list: PI_CODE_LISTED });
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.equal(check(c, "preset").hint,
    'the active preset "Gone" is not in ~/.config/factory/presets.json: run factory settings --preset "Claude Code low" or add it');
});

test("presets AC18 a pi preset while Pi is off fails", async () => {
  const c = await greenRepo({ pi: false, preset: "DeepSeek" });
  writePresets(c.home, DEEPSEEK);
  assert.equal(await main(["doctor"], c), 3);
  assert.ok(c.output.join("\n").includes('FAIL preset – preset "DeepSeek" uses pi, but Pi is off: run factory settings --pi on'));
  assert.deepEqual(piCalls(c), []);
});

test("presets AC18 a pi preset with Pi on is ok", async () => {
  const c = await greenRepo({ pi: true, preset: "DeepSeek" }, { list: PI_CODE_LISTED });
  writePresets(c.home, DEEPSEEK);
  assert.equal(await main(["doctor", "--json"], c), 0);
  assert.equal(check(c, "preset").ok, true);
});

test("presets AC18 a broken presets.json fails the preset check, the others still run", async () => {
  const c = await greenRepo({ pi: false });
  writePresets(c.home, '{"presets":');
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.deepEqual(failing(c), ["preset"]);
  assert.match(check(c, "preset").hint, /^~\/\.config\/factory\/presets\.json is not valid JSON \(/);
  assert.ok(check(c, "no push"), "the checks after it ran");
});

/** Rewrites the repo's .claude/settings.json and commits it, so only "no push" can fail. @param {string} repo @param {(s: any) => void} change */
function changeSettings(repo, change) {
  const path = join(repo, ".claude/settings.json");
  const s = JSON.parse(readFileSync(path, "utf8"));
  change(s);
  writeFileSync(path, JSON.stringify(s));
  git(repo, "commit", "-q", "-am", "change settings");
}

test("AC21 doctor fails no push without the PreToolUse hook", async () => {
  const c = await greenRepo({ pi: false });
  changeSettings(c.cwd, (s) => {
    s.hooks.PreToolUse = s.hooks.PreToolUse.filter((/** @type {any} */ e) => !JSON.stringify(e).includes("factory-no-push.mjs"));
  });
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.deepEqual(failing(c), ["no push"]);
  assert.equal(check(c, "no push").hint,
    "the PreToolUse hook .claude/hooks/factory-no-push.mjs is missing in .claude/settings.json: run factory update");
});

test("AC21 doctor fails no push without the deny rule, naming it", async () => {
  const c = await greenRepo({ pi: false });
  changeSettings(c.cwd, (s) => { s.permissions.deny = []; });
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.equal(check(c, "no push").hint, "git push is not denied: run factory update");
});

test("AC21 doctor's no push is ok with the hook and the deny rule", async () => {
  const c = await greenRepo({ pi: false });
  assert.equal(await main(["doctor", "--json"], c), 0);
  assert.equal(check(c, "no push").ok, true);
});

// Job 024: the board guard hook.
test("024 AC19 doctor's board guard is ok in an initialised, committed repo", async () => {
  const c = await greenRepo({ pi: false });
  assert.equal(await main(["doctor", "--json"], c), 0);
  assert.equal(check(c, "board guard").ok, true);
});

test("024 AC19 doctor fails board guard without its PreToolUse entry", async () => {
  const c = await greenRepo({ pi: false });
  changeSettings(c.cwd, (s) => {
    s.hooks.PreToolUse = s.hooks.PreToolUse.filter((/** @type {any} */ e) => !JSON.stringify(e).includes("factory-board-guard.mjs"));
  });
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.deepEqual(failing(c), ["board guard"]);
  assert.equal(check(c, "board guard").hint,
    "the PreToolUse hook .claude/hooks/factory-board-guard.mjs is missing in .claude/settings.json: run factory update");
});

test("P10 doctor fails the manager hint without its SessionStart entry", async () => {
  const c = await greenRepo({ pi: false });
  changeSettings(c.cwd, (s) => {
    s.hooks.SessionStart = s.hooks.SessionStart.filter((/** @type {any} */ e) => !JSON.stringify(e).includes("factory-manager-hint.mjs"));
  });
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.deepEqual(failing(c), ["manager hint"]);
  assert.equal(check(c, "manager hint").hint,
    "the SessionStart hook .claude/hooks/factory-manager-hint.mjs is missing in .claude/settings.json: run factory update");
});

test("P10 doctor fails the manager hint without its script", async () => {
  const c = await greenRepo({ pi: false });
  rmSync(join(c.cwd, ".claude/hooks/factory-manager-hint.mjs"));
  git(c.cwd, "commit", "-q", "-am", "remove the manager hint");
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.deepEqual(failing(c), ["manager hint"]);
  assert.equal(check(c, "manager hint").hint, ".claude/hooks/factory-manager-hint.mjs is missing: run factory update");
});

test("024 AC19 doctor fails board guard without its script", async () => {
  const c = await greenRepo({ pi: false });
  rmSync(join(c.cwd, ".claude/hooks/factory-board-guard.mjs"));
  git(c.cwd, "commit", "-q", "-am", "remove the board guard");
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.deepEqual(failing(c), ["board guard"]);
  assert.equal(check(c, "board guard").hint, ".claude/hooks/factory-board-guard.mjs is missing: run factory update");
});

test("doctor fails when the read-only hook script is missing", async () => {
  const c = await greenRepo({ pi: false });
  assert.equal(await main(["doctor", "--json"], c), 0);
  assert.equal(check(c, "read-only hook").ok, true);
  const d = await greenRepo({ pi: false });
  rmSync(join(d.cwd, ".claude/hooks/factory-read-only.mjs"));
  git(d.cwd, "commit", "-q", "-am", "remove the read-only hook");
  assert.equal(await main(["doctor", "--json"], d), 3);
  assert.deepEqual(failing(d), ["read-only hook"]);
  assert.equal(check(d, "read-only hook").hint, ".claude/hooks/factory-read-only.mjs is missing: run factory update");
});

test("doctor fails when the no-push hook script is missing", async () => {
  const c = await greenRepo({ pi: false });
  rmSync(join(c.cwd, ".claude/hooks/factory-no-push.mjs"));
  git(c.cwd, "commit", "-q", "-am", "remove the no-push hook");
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.deepEqual(failing(c), ["no push"]);
  assert.equal(check(c, "no push").hint, ".claude/hooks/factory-no-push.mjs is missing: run factory update");
});

test("024 AC19 doctor joins both board guard hints", async () => {
  const c = await greenRepo({ pi: false });
  rmSync(join(c.cwd, ".claude/hooks/factory-board-guard.mjs"));
  changeSettings(c.cwd, (s) => {
    s.hooks.PreToolUse = s.hooks.PreToolUse.filter((/** @type {any} */ e) => !JSON.stringify(e).includes("factory-board-guard.mjs"));
  });
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.equal(check(c, "board guard").hint,
    "the PreToolUse hook .claude/hooks/factory-board-guard.mjs is missing in .claude/settings.json: run factory update; " +
    ".claude/hooks/factory-board-guard.mjs is missing: run factory update");
});

test("024 AC19 doctor's text output names the board guard", async () => {
  const c = await greenRepo({ pi: false });
  assert.equal(await main(["doctor"], c), 0);
  assert.ok(c.output.join("\n").includes("ok   board guard"), c.output.join("\n"));
});

// Job 003: pinned pi-code
/** @param {string} stdout */
const listing = (stdout) => ({ list: { code: 0, stdout, stderr: "" } });

test("pinned AC2 doctor passes pi-code at the pinned version", async () => {
  const c = await greenRepo({ pi: true, piCodeByFactory: true }, listing("User packages:\n  npm:pi-code@1.10.3\n"));
  assert.equal(await main(["doctor", "--json"], c), 0);
  assert.equal(check(c, "pi-code").ok, true);
});

test("pinned AC2 doctor fails pi-code at another version the factory installed", async () => {
  const c = await greenRepo({ pi: true, piCodeByFactory: true }, listing("User packages:\n  npm:pi-code@1.9.0\n"));
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.deepEqual(failing(c), ["pi-code"]);
  const hint = check(c, "pi-code").hint;
  assert.match(hint, /1\.9\.0/);
  assert.match(hint, /1\.10\.3/);
  assert.match(hint, /run factory settings --pi on/);
});

test("pinned AC2 doctor fails a self-installed pi-code at another version with a pi install hint", async () => {
  const c = await greenRepo({ pi: true, piCodeByFactory: false }, listing("User packages:\n  npm:pi-code@1.9.0\n"));
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.deepEqual(failing(c), ["pi-code"]);
  const hint = check(c, "pi-code").hint;
  assert.match(hint, /1\.9\.0/);
  assert.match(hint, /run pi install npm:pi-code@1\.10\.3/);
  assert.doesNotMatch(hint, /factory settings --pi on/);
});

test("pinned AC2 doctor fails a factory-installed pi-code listed without a version (unpinned)", async () => {
  const c = await greenRepo({ pi: true, piCodeByFactory: true }, listing("User packages:\n  npm:pi-code\n"));
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.deepEqual(failing(c), ["pi-code"]);
  const hint = check(c, "pi-code").hint;
  assert.match(hint, /pi-code is not pinned \(npm:pi-code\), the factory pins 1\.10\.3/);
  assert.match(hint, /run factory settings --pi on/);
});

test("pinned AC2 doctor fails a self-installed unpinned pi-code with a pi install hint", async () => {
  const c = await greenRepo({ pi: true, piCodeByFactory: false }, listing("User packages:\n  npm:pi-code\n"));
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.deepEqual(failing(c), ["pi-code"]);
  const hint = check(c, "pi-code").hint;
  assert.match(hint, /pi-code is not pinned/);
  assert.match(hint, /run pi install npm:pi-code@1\.10\.3/);
});

test("pinned AC2 doctor still fails a missing pi-code", async () => {
  const c = await greenRepo({ pi: true }, listing("No packages installed.\n"));
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.deepEqual(failing(c), ["pi-code"]);
  assert.match(check(c, "pi-code").hint, /missing in pi list/);
});

/** A green repo with remote origin and a linked worktree on `branch`, guarded or not. @param {string} branch @param {boolean} guarded */
async function withWorktree(branch, guarded) {
  const c = await greenRepo({ pi: false });
  const repo = c.cwd;
  addBareRemote(repo);
  const wt = join(mkdtempSync(join(tmpdir(), "fx-wt-")), branch.replace("/", "-"));
  git(repo, "worktree", "add", "-q", "-b", branch, wt);
  if (guarded) await guardPushes(fakeCtx({ cwd: repo }), wt);
  return { c, repo, wt };
}

test("push guard AC12 doctor fails a factory worktree where a remote added later is not guarded", async () => {
  const { c, repo, wt } = await withWorktree("factory/001-x", true);
  addBareRemote(repo, "upstream");
  assert.equal(await main(["doctor"], c), 3);
  assert.ok(c.output.join("\n").split("\n").includes(
    `FAIL push guard – git push is not blocked in ${wt} for remote upstream: the next factory job start or task start there sets the guard`), c.output.join("\n"));
});

test("push guard AC12 every unguarded remote and worktree is named, joined with ; ", async () => {
  const { c, repo, wt } = await withWorktree("factory/001-x", false);
  addBareRemote(repo, "upstream");
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.deepEqual(failing(c), ["push guard"]);
  const tail = "the next factory job start or task start there sets the guard";
  assert.equal(check(c, "push guard").hint,
    `git push is not blocked in ${wt} for remote origin: ${tail}; git push is not blocked in ${wt} for remote upstream: ${tail}`);
});

test("push guard AC12 guarded factory worktrees are ok", async () => {
  const { c } = await withWorktree("factory/001-x", true);
  assert.equal(await main(["doctor", "--json"], c), 0);
  assert.equal(check(c, "push guard").ok, true);
});

test("push guard AC12 no worktrees, or no remotes: ok", async () => {
  const none = await greenRepo({ pi: false });
  addBareRemote(none.cwd);
  assert.equal(await main(["doctor", "--json"], none), 0);
  assert.equal(check(none, "push guard").ok, true);
  const bare = await greenRepo({ pi: false });
  git(bare.cwd, "worktree", "add", "-q", "-b", "factory/001-x", join(mkdtempSync(join(tmpdir(), "fx-wt-")), "w"));
  assert.equal(await main(["doctor", "--json"], bare), 0);
  assert.equal(check(bare, "push guard").ok, true);
});

test("push guard AC12 a worktree on another branch, or a factory worktree deleted by hand, is not reported", async () => {
  const side = await withWorktree("side", false);
  assert.equal(await main(["doctor", "--json"], side.c), 0);
  assert.equal(check(side.c, "push guard").ok, true);
  const gone = await withWorktree("factory/001-x", false);
  rmSync(gone.wt, { recursive: true, force: true });
  assert.equal(await main(["doctor", "--json"], gone.c), 0);
  assert.equal(check(gone.c, "push guard").ok, true);
});

test("push guard AC12 core.worktree in the shared config fails with the job start's advice", async () => {
  const c = await greenRepo({ pi: false });
  addBareRemote(c.cwd);
  git(c.cwd, "config", "core.worktree", c.cwd);
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.ok(failing(c).includes("push guard"));
  const hint = check(c, "push guard").hint;
  assert.match(hint, /sets core\.worktree; move it to .*\.git\/config\.worktree/);
});

const TOO_OLD = "git 2.43.0 is too old: the factory needs git 2.46 or newer to block git push in its worktrees; install a newer git (Ubuntu 24.04 ships 2.43: add ppa:git-core/ppa)";
const NOT_CHECKED = "not checked: the push guard needs git 2.46 or newer (see tools)";

test("min git AC3 an old git fails tools with the hint and push guard with not checked", async () => {
  const c = await greenRepo({ pi: false }, {}, { gitVersion: "git version 2.43.0" });
  addBareRemote(c.cwd);
  git(c.cwd, "worktree", "add", "-q", "-b", "factory/001-x", join(mkdtempSync(join(tmpdir(), "fx-wt-")), "w"));
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.deepEqual(failing(c), ["tools", "push guard"]);
  assert.equal(check(c, "tools").hint, TOO_OLD);
  assert.equal(check(c, "push guard").hint, NOT_CHECKED);
  // Nothing that needs git 2.46 ran: no git config call.
  assert.deepEqual(c.calls.filter((x) => x.cmd === "git" && x.args[0] === "config"), []);
});

test("min git AC3 an old git and a missing hc: not found first, then the version text", async () => {
  const c = await greenRepo({ pi: false }, {}, { gitVersion: "git version 2.43.0", hc: { "--version": { code: 127, stdout: "", stderr: "" } } });
  addBareRemote(c.cwd);
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.equal(check(c, "tools").hint, `not found: hc; ${TOO_OLD}`);
  assert.equal(check(c, "push guard").hint, NOT_CHECKED);
});

test("min git AC3 an unreadable git version fails tools and push guard", async () => {
  const c = await greenRepo({ pi: false }, {}, { gitVersion: "hello" });
  addBareRemote(c.cwd);
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.deepEqual(failing(c), ["tools", "push guard"]);
  assert.match(check(c, "tools").hint, /^could not read the git version from git --version \("hello"\): /);
  assert.equal(check(c, "push guard").hint, NOT_CHECKED);
});

test("min git AC3 an old git in a repo without remotes: tools fails, push guard has nothing to check", async () => {
  const c = await greenRepo({ pi: false }, {}, { gitVersion: "git version 2.43.0" });
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.deepEqual(failing(c), ["tools"]);
});

test("min git AC3 the real git (2.46 or newer) passes tools and push guard", async () => {
  const c = await greenRepo({ pi: false });
  addBareRemote(c.cwd);
  assert.equal(await main(["doctor", "--json"], c), 0);
  assert.equal(check(c, "tools").ok, true);
  assert.equal(check(c, "push guard").ok, true);
});

test("AC9 doctor hints when resume is on and the repo has no resume hook, and still passes", async () => {
  const { repo, home } = await initialized();
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }));
  assert.ok(existsSync(join(repo, ".claude/hooks/factory-resume.mjs")), "AC8 init copies the script");
  assert.ok(hasResumeHooks(JSON.parse(readFileSync(join(repo, ".claude/settings.json"), "utf8"))), "AC8 init adds the entries");
  writeSettings(home, { pi: false, resume: true });
  const ctx = () => fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" } });
  let c = ctx();
  assert.equal(await main(["doctor", "--json"], c), 0);
  assert.ok(!JSON.parse(c.output.at(-1) ?? "{}").hints.includes(RESUME_HINT), "installed: no hint");
  git(repo, "rm", "-q", ".claude/hooks/factory-resume.mjs");
  git(repo, "commit", "-q", "-m", "no resume hook");
  c = ctx();
  assert.equal(await main(["doctor", "--json"], c), 0);
  assert.ok(JSON.parse(c.output.at(-1) ?? "{}").hints.includes(RESUME_HINT));
  // The script is back, but the entries are gone from .claude/settings.json.
  git(repo, "revert", "--no-edit", "HEAD");
  const file = join(repo, ".claude/settings.json");
  const json = JSON.parse(readFileSync(file, "utf8"));
  for (const e of ["SessionStart", "SessionEnd"])
    json.hooks[e] = json.hooks[e].filter((/** @type {any} */ x) => !x.hooks.some((/** @type {any} */ h) => String(h.command).includes("factory-resume")));
  writeFileSync(file, JSON.stringify(json, null, 2));
  git(repo, "commit", "-q", "-am", "no resume entries");
  c = ctx();
  assert.equal(await main(["doctor", "--json"], c), 0);
  assert.ok(JSON.parse(c.output.at(-1) ?? "{}").hints.includes(RESUME_HINT), "entries missing: hint");
  writeSettings(home, { pi: false, resume: false });
  c = ctx();
  await main(["doctor", "--json"], c);
  assert.ok(!JSON.parse(c.output.at(-1) ?? "{}").hints.includes(RESUME_HINT), "resume off: no hint");
});

// ---------- codex ----------

/** A green repo with the GPT codex preset in presets.json; `active` makes it the active preset. */
/** @param {{active?: boolean, codex?: Record<string, any>, config?: string|null}} [opts] */
async function codexRepo({ active = false, codex = {}, config = null } = {}) {
  const { repo, home } = await initialized();
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }));
  writeSettings(home, active ? { pi: false, preset: "GPT" } : { pi: false });
  writePresets(home, GPT);
  const trusted = `[projects.${JSON.stringify(repo)}]\ntrust_level = "trusted"\n`;
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex/config.toml"), config ?? trusted);
  const c = fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" }, responses: { codex: {
    "--version": { code: 0, stdout: "codex-cli 0.179.0\n", stderr: "" },
    login: { code: 0, stdout: "Logged in using ChatGPT\n", stderr: "" }, ...codex } } });
  return { c, repo, home };
}
const codexCalls = (/** @type {{calls: {cmd: string}[]}} */ c) => c.calls.filter((x) => x.cmd === "codex");
/** Without the one about the temp folder: a test's home has a long path. @param {{output: string[]}} c @returns {string[]} */
const hintsOf = (c) => JSON.parse(c.output.at(-1) ?? "{}").hints.filter((/** @type {string} */ h) => !h.includes("temp folder"));
const names = (/** @type {{output: string[]}} */ c) => JSON.parse(c.output.at(-1) ?? "{}").checks.map((/** @type {any} */ x) => x.name);

test("codex: no codex preset, no codex check and no codex call", async () => {
  const c = await greenRepo({ pi: false });
  assert.equal(await main(["doctor", "--json"], c), 0);
  assert.deepEqual(names(c).filter((/** @type {string} */ n) => n.startsWith("codex")), []);
  assert.deepEqual(codexCalls(c), []);
});

test("codex: a codex preset in presets.json, everything in place: green, with the codex checks", async () => {
  const { c } = await codexRepo();
  assert.equal(await main(["doctor", "--json"], c), 0, JSON.stringify(failing(c)));
  assert.deepEqual(names(c).filter((/** @type {string} */ n) => n.startsWith("codex")), ["codex", "codex login", "codex trust", "codex import", "codex hooks"]);
  assert.deepEqual(hintsOf(c).filter((h) => /codex|AGENTS/.test(h)), []);
});

test("codex: a claude preset with a codex block is checked like a codex preset", async () => {
  const { c, home } = await codexRepo();
  writePresets(home, MIXED);
  await main(["doctor", "--json"], c);
  assert.ok(names(c).includes("codex login"));
});

test("codex: codex missing, or not logged in", async () => {
  const a = await codexRepo({ active: true, codex: { "--version": { code: 127, stdout: "", stderr: "" } } });
  assert.equal(await main(["doctor", "--json"], a.c), 3);
  assert.match(check(a.c, "codex").hint, /install the Codex CLI/);
  const b = await codexRepo({ codex: { login: { code: 1, stdout: "Not logged in\n", stderr: "" } } });
  assert.equal(await main(["doctor", "--json"], b.c), 3);
  assert.match(check(b.c, "codex login").hint, /run codex login/);
});

test("codex: trust missing is a hint, untrusted fails", async () => {
  const a = await codexRepo({ config: "[tui]\n" });
  assert.equal(await main(["doctor", "--json"], a.c), 0);
  assert.ok(hintsOf(a.c).some((h) => h.includes(`the next codex job start trusts ${a.repo} in ~/.codex/config.toml`)));
  const b = await codexRepo();
  writeFileSync(join(b.home, ".codex/config.toml"), `[projects.${JSON.stringify(b.repo)}]\ntrust_level = "untrusted"\n`);
  assert.equal(await main(["doctor", "--json"], b.c), 3);
  assert.match(check(b.c, "codex trust").hint, /~\/\.codex\/config\.toml says untrusted/);
});

test("codex: the Claude import turned on, or its leftovers in REPO, fail codex import", async () => {
  const { c, repo, home } = await codexRepo();
  writeFileSync(join(home, ".codex/config.toml"), `[projects.${JSON.stringify(repo)}]\ntrust_level = "trusted"\n\n[desktop]\nexternal-agent-import-sync-enabled = true\n`);
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.match(check(c, "codex import").hint, /turn off the Claude import in the Codex app's settings, or set external-agent-import-sync-enabled = false in ~\/\.codex\/config\.toml/);
  const d = await codexRepo();
  mkdirSync(join(d.repo, ".codex/hooks"), { recursive: true });
  mkdirSync(join(d.repo, ".codex/agents"), { recursive: true });
  writeFileSync(join(d.repo, ".codex/agents/mine.toml"), "name = \"mine\"\n");
  // review: a project's own roles are not the import's; only its factory-*.toml copies are.
  assert.equal(await main(["doctor", "--json"], d.c), 3);
  assert.match(check(d.c, "codex import").hint, /^remove \.codex\/hooks: Codex's Claude import left them$/);
  writeFileSync(join(d.repo, ".codex/agents/factory-approver.toml"), "x\n");
  assert.equal(await main(["doctor", "--json"], d.c), 3);
  assert.match(check(d.c, "codex import").hint, /remove \.codex\/hooks and \.codex\/agents\/factory-\*\.toml: Codex's Claude import left them/);
});

test("codex: missing factory entries fail codex hooks; a foreign entry is a hint", async () => {
  const { c, repo } = await codexRepo();
  writeFileSync(join(repo, ".codex/hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "node /x/mine.mjs" }] }] } }));
  git(repo, "commit", "-qam", "hooks by hand");
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.match(check(c, "codex hooks").hint, /\.codex\/hooks\.json lacks .*factory-no-push\.mjs.*: run factory update/);
  assert.ok(hintsOf(c).some((h) => h.includes("node /x/mine.mjs") && h.includes("without Codex's hook trust check")));
});

test("codex: AGENTS.md that differs from CLAUDE.md is a hint; the same text or only one file is quiet", async () => {
  const { c, repo } = await codexRepo();
  writeFiles(repo, { "CLAUDE.md": "# rules\n", "AGENTS.md": "# other rules\n" });
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "docs");
  assert.equal(await main(["doctor", "--json"], c), 0);
  assert.ok(hintsOf(c).includes("hint: codex agents read AGENTS.md, claude agents CLAUDE.md: make them say the same"));
  writeFiles(repo, { "AGENTS.md": "# rules\n" });
  git(repo, "commit", "-qam", "same");
  const again = fakeCtx({ cwd: repo, home: c.home, env: { HC_TERMINAL_ID: "t2y" }, responses: { codex: {
    "--version": { code: 0, stdout: "x\n", stderr: "" }, login: { code: 0, stdout: "", stderr: "" } } } });
  assert.equal(await main(["doctor", "--json"], again), 0);
  assert.ok(!hintsOf(again).some((h) => h.includes("AGENTS.md")));
});

test("codex: an uncommitted .codex/hooks.json fails committed", async () => {
  const c = await greenRepo({ pi: false });
  const repo = c.cwd;
  writeFileSync(join(repo, ".codex/hooks.json"), JSON.stringify({ hooks: {} }));
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.match(check(c, "committed").hint, /\.codex\/hooks\.json/);
});

test("review: the commit hints name .codex/hooks.json, never all of .codex", async () => {
  const repo = await makeRepo("hint", { "package.json": "{}" });
  const c = fakeCtx({ cwd: repo, home: mkdtempSync(join(tmpdir(), "fx-home-")) });
  assert.equal(await main(["init", "--no-mod"], c), 0);
  assert.match(c.output.join("\n"), /git add \.claude \.codex\/hooks\.json \.agents\/skills\/factory factory && git commit/);
});

test("manager on codex: doctor does not count the factory's own role files as import leftovers", async () => {
  const { c, repo } = await codexRepo();
  mkdirSync(join(repo, ".codex/agents"), { recursive: true });
  writeFileSync(join(repo, ".codex/agents/factory-recon.toml"), `${CODEX_HEADER}name = "factory-recon"\n`);
  assert.equal(await main(["doctor", "--json"], c), 0, JSON.stringify(failing(c)));
  writeFileSync(join(repo, ".codex/agents/factory-approver.toml"), "name = \"imported\"\n");
  assert.equal(await main(["doctor", "--json"], c), 3);
  assert.match(check(c, "codex import").hint, /\.codex\/agents\/factory-\*\.toml/);
});

test("P4 doctor shows the project's code in an ok line", async () => {
  const { repo, home } = await initialized();
  mkdirSync(join(home, ".config/factory"), { recursive: true });
  writeFileSync(join(home, ".config/factory/codes.json"), JSON.stringify({ "/gone/repo": "ab", [realpathSync(repo)]: "hm" }));
  const c = fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" } });
  await main(["doctor"], c);
  assert.match(c.output.join("\n"), /^ok {3}project code hm \(~\/\.config\/factory\/codes\.json\)$/m);
  // An entry whose repo is gone stays.
  assert.equal(JSON.parse(readFileSync(join(home, ".config/factory/codes.json"), "utf8"))["/gone/repo"], "ab");
});

test("P4 doctor fails the project code on a broken codes.json, the other checks still run", async () => {
  const { repo, home } = await initialized();
  mkdirSync(join(home, ".config/factory"), { recursive: true });
  writeFileSync(join(home, ".config/factory/codes.json"), "{");
  const c = fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" } });
  assert.equal(await main(["doctor", "--json"], c), 3);
  const checks = JSON.parse(c.output.at(-1) ?? "{}").checks;
  const code = checks.find((/** @type {any} */ x) => x.name === "project code");
  assert.equal(code.ok, false);
  assert.match(code.hint, /codes\.json is not valid/);
  assert.ok(checks.some((/** @type {any} */ x) => x.name === "preset"), "the checks after it ran");
});

test("doctor hints at manifests and lockfiles in hotspots, and stays green", async () => {
  const { repo, home } = await initialized();
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }));
  const file = join(repo, "factory/project.json");
  const run = async (/** @type {string[]|undefined} */ hotspots) => {
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), hotspots }));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "--allow-empty", "-m", "hotspots");
    const c = fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" } });
    assert.equal(await main(["doctor", "--json"], c), 0);
    assert.deepEqual(failing(c), []);
    return JSON.parse(c.output.at(-1) ?? "{}").hints.filter((/** @type {string} */ h) => h.includes("hotspots"));
  };
  const hints = await run(["**/migrations/**", "app/package.json", "**/Cargo.lock"]);
  assert.equal(hints.length, 1);
  assert.match(hints[0], /lists app\/package\.json, \*\*\/Cargo\.lock: jobs wait/);
  assert.doesNotMatch(hints[0], /migrations/);
  assert.deepEqual(await run(undefined), []);
});

/** A green repo whose project.json is `config`, with one result file per entry of `checks` (its steps). */
async function timedRepo(/** @type {object} */ config, /** @type {object[][]} */ checks) {
  const c = await greenRepo({ pi: false });
  writeFileSync(join(c.cwd, "factory/project.json"), JSON.stringify({ version: 1, ...config }));
  git(c.cwd, "add", "factory/project.json");
  git(c.cwd, "commit", "-q", "-m", "config");
  mkdirSync(join(c.cwd, "factory/jobs/001"), { recursive: true });
  checks.forEach((steps, i) => writeFileSync(join(c.cwd, `factory/jobs/001/check-${i + 1}.json`), JSON.stringify({ steps })));
  return c;
}
const ran = (/** @type {string|null} */ component, /** @type {string} */ kind, /** @type {string} */ command, /** @type {number} */ seconds, /** @type {object} */ more = {}) =>
  ({ component, kind, command, code: 0, seconds, ...more });
const times = (/** @type {number} */ n, /** @type {object[]} */ ...steps) => Array.from({ length: n }, () => steps);
/** doctor exits 0 with no failed check; returns its hints. */
async function timeHints(/** @type {Awaited<ReturnType<typeof timedRepo>>} */ c) {
  assert.equal(await main(["doctor", "--json"], c), 0);
  assert.deepEqual(failing(c), []);
  return hintsOf(c).filter((h) => h !== DESIGN_HINT);
}
const inMid = (/** @type {string} */ name, /** @type {object} */ more) => ({ paths: [`${name}/**`], queue: { test: "mid" }, ...more });

test("AC12 doctor names a test or e2e step in the wrong queue with the command to run", async () => {
  const c = await timedRepo({ components: {
    backend: inMid("backend", { test: "pytest" }),
    web: { paths: ["web/**"], test: "vitest", e2e: "playwright", queue: { test: "long", e2e: "long" } },
  } }, times(20, ran("backend", "test", "pytest", 540), ran("web", "test", "vitest", 29), ran("web", "e2e", "playwright", 30)));
  assert.deepEqual(await timeHints(c), [
    'hint: backend test takes 9 min (median of 20 runs) and is in the mid queue: run factory config --queue backend.test=long',
    'hint: web test takes 29 s (median of 20 runs) and is in the long queue: run factory config --queue web.test=short',
    'hint: web e2e takes 30 s (median of 20 runs) and is in the long queue: run factory config --queue web.e2e=mid',
  ]);
});

test("AC12 doctor names a gate command over 3 min, and no queue for a gate", async () => {
  const c = await timedRepo({ gate: ["make all", "make fmt"], components: { core: { paths: ["core/**"], gate: ["cargo clippy", "cargo fmt"] } } },
    times(3, ran(null, "gate", "make all", 240), ran(null, "gate", "make fmt", 180),
      ran("core", "gate", "cargo clippy", 250), ran("core", "gate", "cargo fmt", 40)));
  assert.deepEqual(await timeHints(c), [
    'hint: repo gate "make all" takes 4 min: move it to a component\'s test',
    'hint: core gate "cargo clippy" takes 4 min: move it to the component\'s test',
  ]);
});

test("queue AC12 doctor's command works as printed for a component with a space in its name", async () => {
  const c = await timedRepo({ components: { "my ui": { paths: ["web/**"], test: "vitest", queue: { test: "mid" } } } }, times(3, ran("my ui", "test", "vitest", 5)));
  assert.deepEqual(await timeHints(c), ["hint: my ui test takes 5 s (median of 3 runs) and is in the mid queue: run factory config --queue 'my ui.test=short'"]);
});

test("queue AC12 doctor has one line for all steps without a queue whose times are known, and names none of them twice", async () => {
  const web = { paths: ["web/**"], test: "vitest", e2e: "playwright" };
  const both = await timedRepo({ components: { web, api: { paths: ["api/**"], test: "go test" } } }, times(3, ran("web", "test", "vitest", 5), ran("web", "e2e", "playwright", 500)));
  assert.deepEqual(await timeHints(both), ["hint: 2 steps have no queue yet and their times are known: run factory config --queue auto"]);
  const one = await timedRepo({ components: { web: { ...web, queue: { test: "mid" } } } }, times(3, ran("web", "test", "vitest", 5), ran("web", "e2e", "playwright", 500)));
  assert.deepEqual(await timeHints(one), [
    "hint: 1 step has no queue yet and its time is known: run factory config --queue auto",
    "hint: web test takes 5 s (median of 3 runs) and is in the mid queue: run factory config --queue web.test=short",
  ]);
});

test("AC12 doctor says nothing for a fitting queue, 2 runs, or a command that is no longer in the config", async () => {
  const c = await timedRepo({ components: {
    backend: inMid("backend", { test: "pytest" }),
    web: { paths: ["web/**"], test: "vitest" },
    api: { paths: ["api/**"], test: "go test" },
  } }, [
    ...times(3, ran("backend", "test", "pytest", 179), ran("web", "test", "old vitest", 5), ran("gone", "test", "go test", 5)),
    ...times(2, ran("api", "test", "go test", 5)),
  ]);
  assert.deepEqual(await timeHints(c), []);
});

test("AC12 doctor names long for a step that timed out three times at 20 min in mid", async () => {
  const c = await timedRepo({ components: { backend: inMid("backend", { test: "pytest" }) } },
    times(3, ran("backend", "test", "pytest", 1200, { code: 124, timedOut: true })));
  assert.deepEqual(await timeHints(c), [
    'hint: backend test takes 20 min (median of 3 runs) and is in the mid queue: run factory config --queue backend.test=long',
  ]);
});

test("AC12 doctor shows a time up to 3 minutes in seconds: from 180 s on a test belongs in long", async () => {
  const comp = (/** @type {string} */ name, /** @type {string} */ test, /** @type {string} */ queue) => ({ paths: [`${name}/**`], test, queue: { test: queue } });
  const c = await timedRepo({ components: { app: comp("app", "vitest", "long"), api: comp("api", "go test", "mid"), core: comp("core", "cargo test", "mid") } },
    times(3, ran("app", "test", "vitest", 179), ran("api", "test", "go test", 180), ran("core", "test", "cargo test", 200)));
  assert.deepEqual(await timeHints(c), [
    'hint: app test takes 179 s (median of 3 runs) and is in the long queue: run factory config --queue app.test=mid',
    'hint: api test takes 180 s (median of 3 runs) and is in the mid queue: run factory config --queue api.test=long',
    'hint: core test takes 3 min (median of 3 runs) and is in the mid queue: run factory config --queue core.test=long',
  ]);
});

test("AC12 doctor names maxChecks as outdated", async () => {
  const c = await timedRepo({ maxChecks: 2 }, []);
  assert.deepEqual(await timeHints(c), ["hint: maxChecks in factory/project.json is outdated: factory update moves it to queues.long.slots"]);
});

/** @param {string} repo @param {string} home @param {string} [version] of Claude Code */
async function folders(repo, home, version = "") {
  const c = fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" }, responses: { claude: { "--version": { code: 0, stdout: version, stderr: "" } } } });
  await main(["doctor", "--json"], c);
  const out = JSON.parse(c.output.at(-1) ?? "{}"), found = out.checks.find((/** @type {any} */ x) => x.name === "folders");
  return { ok: found.ok, hint: found.hint, hints: out.hints.join("\n") };
}

test("doctor fails \"folders\" while settings.local.json is missing or lacks one of both folders, until factory update", async () => {
  const { repo, home } = await initialized();
  const path = join(repo, ".claude/settings.local.json"), both = JSON.parse(readFileSync(path, "utf8")).permissions.additionalDirectories;
  assert.equal(both.length, 2);
  const write = (/** @type {unknown} */ additionalDirectories) => writeFileSync(path, JSON.stringify({ permissions: { additionalDirectories } }));
  for (const [i, dir] of both.entries()) {
    write([both[1 - i]]);
    const r = await folders(repo, home);
    assert.equal(r.ok, false);
    assert.ok(r.hint.includes(dir) && !r.hint.includes(` ${both[1 - i]}`), r.hint);
  }
  write("/x");
  assert.equal((await folders(repo, home)).ok, false, "a wrong type is no crash");
  rmSync(path);
  assert.match((await folders(repo, home)).hint, /settings\.local\.json .*run factory update/);
  assert.equal(await main(["update"], fakeCtx({ cwd: repo, home })), 0);
  assert.equal((await folders(repo, home)).ok, true);
});

test("doctor fails \"folders\" when git tracks settings.local.json or Claude Code is too old to read it in a worktree", async () => {
  const { repo, home } = await initialized();
  for (const [version, ok] of /** @type {const} */ ([["2.1.210 (Claude Code)", false], ["1.9.999", false], ["2.0.300", false], ["2.1.211 (Claude Code)", true], ["2.2.0", true], ["3.0.0", true], ["what", true]]))
    assert.equal((await folders(repo, home, version)).ok, ok, version);
  assert.match((await folders(repo, home, "2.1.210 (Claude Code)")).hint, /Claude Code 2\.1\.210 .*2\.1\.211 or newer/);
  git(repo, "add", "-f", ".claude/settings.local.json");
  assert.match((await folders(repo, home)).hint, /git rm --cached/);
});

test("doctor hints at folders of one machine in the committed settings.json", async () => {
  const { repo, home } = await initialized(), path = join(repo, ".claude/settings.json");
  assert.doesNotMatch((await folders(repo, home)).hints, /folders of one machine/);
  const s = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...s, permissions: { ...s.permissions, additionalDirectories: ["../docs", "~/x", "/home/old/app/factory"] } }));
  assert.match((await folders(repo, home)).hints, /folders of one machine \(\/home\/old\/app\/factory\)/);
});

test("pick doctor names long UI tests that every task check runs as a whole, and the job that changes it", async () => {
  const PLAY = { "ui/package.json": JSON.stringify({ scripts: { e2e: "playwright test" }, devDependencies: { "@playwright/test": "^1.66.0" } }), "ui/playwright.config.ts": "export default {};\n" };
  const e2e = "pnpm --dir ui e2e";
  const hints = async (/** @type {number} */ seconds, /** @type {{runs?: number, ui?: object, map?: object}} */ { runs = 3, ui = {}, map } = {}) => {
    const c = await timedRepo({ components: { ui: { paths: ["ui/**"], e2e, queue: { e2e: "long" }, ...ui } } }, times(runs, ran("ui", "e2e", /** @type {any} */ (ui).e2e ?? e2e, seconds)));
    for (const [f, text] of Object.entries({ ...PLAY, ...(map ? { "factory/log/test-map-ui.json": JSON.stringify(map) } : {}) })) {
      mkdirSync(join(c.cwd, f, ".."), { recursive: true });
      writeFileSync(join(c.cwd, f), text);
    }
    git(c.cwd, "add", "ui");
    git(c.cwd, "commit", "-q", "-m", "ui");
    return (await timeHints(c)).filter((h) => h.includes("task check"));
  };
  const map = { component: "ui", command: e2e, head: "a", root: "ui/e2e", dirs: ["ui/e2e"], cut: false, files: [], specs: {}, tests: {}, red: [] };
  assert.deepEqual(await hints(240), ["hint: ui e2e takes 4 min (median of 3 runs) in every task check. With this line in factory/backlog.md built, it runs only the tests a task can concern: "
    + "- [ ] Every UI test calls testMap of factory/tools/test-map.mjs in a fixture, and their build has source maps"]);
  assert.match((await hints(840))[0], /^hint: ui e2e takes 14 min \(median of 3 runs\) and is left out of every task check, because it is over the budget\. With this line/);
  assert.match((await hints(840, { ui: { inTask: { e2e: "always" } } }))[0], /\) in every task check\. /);
  assert.deepEqual(await hints(840, { ui: { inTask: { e2e: "never" } } }), []);
  for (const none of [await hints(179), await hints(840, { runs: 2 }), await hints(840, { map }), await hints(840, { ui: { pick: { e2e: false } } }), await hints(840, { ui: { e2e: "make e2e" } })])
    assert.deepEqual(none, []);
  assert.equal((await hints(840, { map: { ...map, command: "another one" } })).length, 1);
});
