import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { validateConfig } from "../src/config.js";
import { BOARD_GUARD_HOOK_COMMAND } from "../src/kit/settings.js";
import { bandMarketplace, TEMPLATES_DIR } from "../src/kit/render.js";
import "../src/commands/index.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { commit, git, makeRepo, writeFiles } from "./helpers/git-repo.js";

const read = (/** @type {string} */ repo, /** @type {string} */ p) => readFileSync(join(repo, p), "utf8");

test("init writes project.json, settings, the managed files and the project files", async () => {
  const repo = await makeRepo("my repo", { "package.json": JSON.stringify({ scripts: { test: "vitest" } }), "pnpm-lock.yaml": "" });
  const ctx = fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.equal(await main(["init", "--no-mod"], ctx), 0);
  assert.equal(JSON.parse(read(repo, "factory/project.json")).components.node.test, "pnpm run test");
  // Left out, not written as the default: a value in the file is the human's, and factory update fills only what is missing.
  const project = JSON.parse(read(repo, "factory/project.json"));
  assert.deepEqual(["queue" in project.components.node, validateConfig(project).components.node.queue.test], [false, "long"]);
  assert.ok(JSON.parse(read(repo, ".claude/settings.json")).permissions.allow.includes("Bash(factory *)"));
  assert.match(read(repo, "factory/.gitignore"), /jobs\//);
  assert.ok(existsSync(join(repo, "factory/architecture.md")));
  assert.ok(existsSync(join(repo, "factory/backlog.md")));
  assert.match(ctx.output.join("\n"), /\/factory setup/);
});

test("init keeps an existing project.json and architecture.md", async () => {
  const repo = await makeRepo();
  writeFiles(repo, { "factory/project.json": JSON.stringify({ version: 1, maxParallel: 1 }), "factory/architecture.md": "mine" });
  assert.equal(await main(["init", "--no-mod"], fakeCtx({ cwd: repo, home: join(repo, "..") })), 0);
  assert.equal(JSON.parse(read(repo, "factory/project.json")).maxParallel, 1);
  assert.equal(read(repo, "factory/architecture.md"), "mine");
});

test("update without project.json says to run init", async () => {
  const repo = await makeRepo();
  const ctx = fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.equal(await main(["update"], ctx), 2);
  assert.match(ctx.errors.join(""), /run factory init/);
});

test("update reports a hand-edited file with exit code 3", async () => {
  const repo = await makeRepo();
  const ctx = fakeCtx({ cwd: repo, home: join(repo, "..") });
  await main(["init", "--no-mod"], ctx);
  writeFileSync(join(repo, "factory/.gitignore"), "mine\n");
  const c2 = fakeCtx({ cwd: repo, home: join(repo, "..") });
  // A new kit version would change the file; simulate by forgetting the lock hash.
  const lock = JSON.parse(read(repo, "factory/kit.lock.json"));
  lock.files["factory/.gitignore"] = "0";
  writeFileSync(join(repo, "factory/kit.lock.json"), JSON.stringify(lock));
  assert.equal(await main(["update"], c2), 3);
  assert.match(c2.output.join("\n"), /factory\/\.gitignore.*\.kit-new/);
});

test("init refuses a .claude/settings.json that is not JSON instead of replacing it", async () => {
  const repo = await makeRepo("my repo", { "package.json": "{}", ".claude/settings.json": "{ // mine\n \"model\": \"x\" }" });
  const ctx = fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.equal(await main(["init", "--no-mod"], ctx), 1);
  assert.equal(read(repo, ".claude/settings.json"), "{ // mine\n \"model\": \"x\" }");
  assert.match(ctx.errors.join(""), /\.claude\/settings\.json is not valid JSON/);
});

test("init in a folder without git runs git init and writes project.json with mainBranch main", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-new-"));
  const ctx = fakeCtx({ cwd: dir, home: join(dir, "..") });
  assert.equal(await main(["init", "--no-mod"], ctx), 0);
  assert.ok(existsSync(join(dir, ".git")));
  const config = JSON.parse(read(dir, "factory/project.json"));
  assert.equal(config.mainBranch, "main");
  assert.deepEqual(config.components, {});
  assert.match(ctx.output.join("\n"), /no stack detected/);
});

test("init and update write no product.md or decisions.md; architecture.md has ## Patterns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-new-"));
  assert.equal(await main(["init", "--no-mod"], fakeCtx({ cwd: dir, home: join(dir, "..") })), 0);
  const absent = () => { for (const f of ["factory/product.md", "factory/decisions.md"]) assert.ok(!existsSync(join(dir, f)), f); };
  absent();
  assert.match(read(dir, "factory/architecture.md"), /^## Patterns$/m);
  assert.equal(await main(["update"], fakeCtx({ cwd: dir, home: join(dir, "..") })), 0);
  absent();
});

test("init in a repo without commits uses the unborn branch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-new-"));
  execFileSync("git", ["init", "-q", "-b", "trunk"], { cwd: dir });
  assert.equal(await main(["init", "--no-mod"], fakeCtx({ cwd: dir, home: join(dir, "..") })), 0);
  assert.equal(JSON.parse(read(dir, "factory/project.json")).mainBranch, "trunk");
});

test("AC9 init shows the settings hint before Next: while no choice is made", async () => {
  const repo = await makeRepo("my repo", { "package.json": "{}" });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const ctx = fakeCtx({ cwd: repo, home });
  assert.equal(await main(["init", "--no-mod"], ctx), 0);
  const text = ctx.output.join("\n");
  const hint = text.indexOf("hint: run factory settings to choose Claude only or Claude + Pi");
  assert.ok(hint >= 0, text);
  assert.ok(hint < text.indexOf("Next:"));
});

test("AC9 init shows no settings hint once a choice is made", async () => {
  const repo = await makeRepo("my repo", { "package.json": "{}" });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  writeFiles(home, { ".config/factory/settings.json": JSON.stringify({ pi: false }) });
  const ctx = fakeCtx({ cwd: repo, home });
  assert.equal(await main(["init", "--no-mod", "--json"], ctx), 0);
  assert.deepEqual(JSON.parse(ctx.output.at(-1) ?? "{}").hints, []);
  assert.ok(!ctx.calls.some((x) => x.cmd === "pi"));
});

test("AC21 update adds the no-push hook to old settings once and installs its script", async () => {
  const repo = await makeRepo();
  await main(["init", "--no-mod"], fakeCtx({ cwd: repo, home: join(repo, "..") }));
  const old = JSON.parse(read(repo, ".claude/settings.json"));
  delete old.hooks.PreToolUse;
  writeFileSync(join(repo, ".claude/settings.json"), JSON.stringify(old));
  for (let i = 0; i < 2; i++) await main(["update"], fakeCtx({ cwd: repo, home: join(repo, "..") }));
  const pre = JSON.parse(read(repo, ".claude/settings.json")).hooks.PreToolUse;
  assert.equal(pre.filter((/** @type {any} */ e) => JSON.stringify(e).includes("factory-no-push.mjs")).length, 1);
  assert.ok(existsSync(join(repo, ".claude/hooks/factory-no-push.mjs")));
});

/** The board guard's PreToolUse entries in a repo's settings. @param {string} repo */
const boardGuards = (repo) => (JSON.parse(read(repo, ".claude/settings.json")).hooks.PreToolUse ?? [])
  .filter((/** @type {any} */ e) => JSON.stringify(e).includes("factory-board-guard.mjs"));

test("AC18 init installs the board guard script, its settings entry once and its lock hash", async () => {
  const repo = await makeRepo();
  assert.equal(await main(["init", "--no-mod"], fakeCtx({ cwd: repo, home: join(repo, "..") })), 0);
  const script = read(repo, ".claude/hooks/factory-board-guard.mjs");
  assert.equal(script, readFileSync(join(TEMPLATES_DIR, "claude/hooks/factory-board-guard.mjs"), "utf8"));
  assert.deepEqual(boardGuards(repo), [{ matcher: "Write|Edit|MultiEdit|NotebookEdit",
    hooks: [{ type: "command", command: BOARD_GUARD_HOOK_COMMAND, timeout: 10 }] }]);
  const lock = JSON.parse(read(repo, "factory/kit.lock.json"));
  assert.equal(lock.files[".claude/hooks/factory-board-guard.mjs"], createHash("sha256").update(script).digest("hex"));
});

test("AC18 update adds the board guard to a previous kit's repo once, keeping one no-push entry", async () => {
  const repo = await makeRepo();
  await main(["init", "--no-mod"], fakeCtx({ cwd: repo, home: join(repo, "..") }));
  // The previous kit: the no-push entry only, no board guard script and no lock entry for it.
  const old = JSON.parse(read(repo, ".claude/settings.json"));
  old.hooks.PreToolUse = old.hooks.PreToolUse.filter((/** @type {any} */ e) => !JSON.stringify(e).includes("factory-board-guard.mjs"));
  writeFileSync(join(repo, ".claude/settings.json"), JSON.stringify(old));
  rmSync(join(repo, ".claude/hooks/factory-board-guard.mjs"));
  const lock = JSON.parse(read(repo, "factory/kit.lock.json"));
  delete lock.files[".claude/hooks/factory-board-guard.mjs"];
  writeFileSync(join(repo, "factory/kit.lock.json"), JSON.stringify(lock));
  for (let i = 0; i < 2; i++) assert.equal(await main(["update"], fakeCtx({ cwd: repo, home: join(repo, "..") })), 0);
  assert.ok(existsSync(join(repo, ".claude/hooks/factory-board-guard.mjs")));
  assert.equal(boardGuards(repo).length, 1);
  const pre = JSON.parse(read(repo, ".claude/settings.json")).hooks.PreToolUse;
  assert.equal(pre.filter((/** @type {any} */ e) => JSON.stringify(e).includes("factory-no-push.mjs")).length, 1);
});

test("update refuses a linked .claude/.gitignore, settings.json or project.json before it writes anything", async () => {
  for (const name of [".claude/.gitignore", ".claude/settings.json", "factory/project.json"]) {
    const repo = await makeRepo();
    await main(["init", "--no-mod"], fakeCtx({ cwd: repo, home: join(repo, "..") }));
    const out = join(mkdtempSync(join(tmpdir(), "fx-out-")), "id_key");
    writeFileSync(out, name.endsWith("project.json") ? read(repo, name) : "{}\n");
    rmSync(join(repo, name));
    symlinkSync(out, join(repo, name));
    const lock = read(repo, "factory/kit.lock.json");
    const c = fakeCtx({ cwd: repo, home: join(repo, "..") });
    assert.equal(await main(["update", "--json"], c), 3);
    assert.match(JSON.parse(c.output.at(-1) ?? "{}").error, new RegExp(`^${name.replaceAll(".", "\\.")} is not a plain file`));
    assert.ok(lstatSync(join(repo, name)).isSymbolicLink());
    assert.equal(read(repo, "factory/kit.lock.json"), lock);
  }
});

test("init writes factory/.gitattributes: decisions.md entries two branches append merge without a conflict", async () => {
  const repo = await makeRepo("my repo", { "package.json": "{}" });
  assert.equal(await main(["init", "--no-mod"], fakeCtx({ cwd: repo, home: join(repo, "..") })), 0);
  assert.equal(read(repo, "factory/.gitattributes"), "/decisions.md merge=union\n");
  assert.ok("factory/.gitattributes" in JSON.parse(read(repo, "factory/kit.lock.json")).files);
  commit(repo, { "factory/decisions.md": "# Decisions\n\n## 2026-12-01 Postgres\nx\n" }, "kit");
  git(repo, "switch", "-q", "-c", "job-a");
  commit(repo, { "factory/decisions.md": "# Decisions\n\n## 2026-12-01 Postgres\nx\n\n## 2026-12-10 REST\na\n" }, "a");
  git(repo, "switch", "-q", "main");
  commit(repo, { "factory/decisions.md": "# Decisions\n\n## 2026-12-01 Postgres\nx\n\n## 2026-12-11 No cache\nb\n" }, "b");
  git(repo, "merge", "-q", "--no-edit", "job-a");
  const merged = read(repo, "factory/decisions.md");
  for (const h of ["## 2026-12-01 Postgres", "## 2026-12-10 REST", "## 2026-12-11 No cache"]) assert.ok(merged.includes(h), h);
  assert.doesNotMatch(merged, /<<<<<<<|>>>>>>>/);
});

test("init leaves logging off and says how to turn it on and what a log holds", async () => {
  const repo = await makeRepo();
  const ctx = fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.equal(await main(["init", "--no-mod"], ctx), 0);
  assert.equal(existsSync(join(repo, "factory/log.on")), false);
  assert.match(ctx.output.join("\n"), /logging: off \(factory log on records everything the agents read and print, .*secrets/);
});

test("init again leaves logging on where the human turned it on", async () => {
  const repo = await makeRepo();
  const run = (/** @type {string[]} */ ...args) => main(args, fakeCtx({ cwd: repo, home: join(repo, "..") }));
  assert.equal(await run("init", "--no-mod"), 0);
  assert.equal(await run("log", "on"), 0);
  const ctx = fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.equal(await main(["init", "--no-mod"], ctx), 0);
  assert.ok(existsSync(join(repo, "factory/log.on")));
  assert.match(ctx.output.join("\n"), /logging: on \(factory log off/);
});

test("P10 init installs the manager hint script, its SessionStart entry and its lock hash", async () => {
  const repo = await makeRepo();
  assert.equal(await main(["init", "--no-mod"], fakeCtx({ cwd: repo, home: join(repo, "..") })), 0);
  const script = read(repo, ".claude/hooks/factory-manager-hint.mjs");
  assert.equal(script, readFileSync(join(TEMPLATES_DIR, "claude/hooks/factory-manager-hint.mjs"), "utf8"));
  const entries = JSON.parse(read(repo, ".claude/settings.json")).hooks.SessionStart
    .filter((/** @type {any} */ e) => JSON.stringify(e).includes("factory-manager-hint.mjs"));
  assert.equal(entries.length, 1);
  const lock = JSON.parse(read(repo, "factory/kit.lock.json"));
  assert.equal(lock.files[".claude/hooks/factory-manager-hint.mjs"], createHash("sha256").update(script).digest("hex"));
});

// ---- queue settings spec, AC 1-3: factory update writes missing queues from measured times

/** A repo with this project.json (4 spaces), committed, and 3 results of each step (2 of `few`). @param {object} project */
async function measuredRepo(project) {
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify(project, null, 4) + "\n" });
  mkdirSync(join(repo, "factory/jobs/001"), { recursive: true });
  const step = (/** @type {string} */ component, /** @type {string} */ kind, /** @type {string} */ command, /** @type {number} */ seconds) => ({ component, kind, command, code: 0, seconds });
  for (let i = 1; i <= 3; i++) writeFileSync(join(repo, `factory/jobs/001/check-${i}.json`), JSON.stringify({ steps: [
    step("ui", "test", "vitest", 2), step("ui", "e2e", "playwright", 243), step("api", "test", "go test", 5), step("api", "e2e", "bats", 48), step("old", "test", "make test", 40),
    ...(i < 3 ? [step("few", "test", "pytest", 5)] : []), step("few", "e2e", "the old command", 5)] }));
  return repo;
}
const PROJECT = { version: 1, note: "mine", maxParallel: 2, components: {
  ui: { paths: ["ui/**"], test: "vitest", e2e: "playwright", owner: "me" }, api: { queue: { test: "mid" }, paths: ["api/**"], test: "go test", e2e: "bats" },
  old: { paths: ["old/**"], test: "make test", queue: null }, few: { paths: ["few/**"], test: "pytest", e2e: "the new command" } } };
const updated = async (/** @type {string} */ repo, /** @type {string[]} */ ...args) => {
  const c = fakeCtx({ cwd: repo, home: join(repo, "..") });
  const code = await main(["update", ...args], c);
  return { code, text: c.output.join("\n") };
};

test("queue AC1 AC2 update writes the fitting queue where none is set, keeps the rest of the file and commits nothing", async () => {
  const repo = await measuredRepo(PROJECT);
  const before = git(repo, "rev-parse", "HEAD").toString();
  const dry = await updated(repo, "--dry-run");
  assert.ok(dry.text.includes("would write queues to factory/project.json: ui test short (2 s), ui e2e long (4 min), api e2e mid (48 s), old test mid (40 s)"), dry.text);
  assert.equal(read(repo, "factory/project.json"), JSON.stringify(PROJECT, null, 4) + "\n");
  const r = await updated(repo);
  assert.equal(r.code, 0);
  assert.ok(r.text.includes("\nqueues written to factory/project.json: ui test short (2 s), ui e2e long (4 min), api e2e mid (48 s), old test mid (40 s)"), r.text);
  const { ui, api, old, few } = PROJECT.components;
  // The set value stays, although 5 s were measured; `few` has 2 runs of its test and none of today's e2e command.
  // A new queue stands before paths, one that is there stays where it is.
  assert.equal(read(repo, "factory/project.json"), JSON.stringify({ ...PROJECT, components: { ui: { queue: { test: "short", e2e: "long" }, ...ui },
    api: { ...api, queue: { test: "mid", e2e: "mid" } }, old: { ...old, queue: { test: "mid" } }, few } }, null, 4) + "\n");
  assert.equal(git(repo, "rev-parse", "HEAD").toString(), before);
  assert.equal(existsSync(join(repo, "factory/project.json.lock")), false);
  const bytes = read(repo, "factory/project.json");
  const c = fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.equal(await main(["update", "--json"], c), 0);
  const data = JSON.parse(c.output.at(-1) ?? "{}");
  assert.deepEqual([data.queues, data.maxChecks], [[], null]);
  assert.equal(read(repo, "factory/project.json"), bytes);
});

test("queue AC1 update leaves a project.json it has nothing to add to byte for byte, however it is written", async () => {
  const text = '{ "version": 1,\r\n  "components": { "ui": { "paths": ["ui/**"], "test": "vitest", "queue": { "test": "long" } } } }';
  const repo = await measuredRepo({});
  writeFileSync(join(repo, "factory/project.json"), text);
  assert.equal((await updated(repo)).code, 0);
  assert.equal(read(repo, "factory/project.json"), text);
});

test("queue AC1 update keeps an indent with tabs", async () => {
  const repo = await measuredRepo(PROJECT);
  writeFileSync(join(repo, "factory/project.json"), JSON.stringify(PROJECT, null, "\t") + "\n");
  assert.equal((await updated(repo)).code, 0);
  const text = read(repo, "factory/project.json");
  assert.equal(text, JSON.stringify(JSON.parse(text), null, "\t") + "\n");
});

test("queue AC3 update moves maxChecks to queues.long.slots, at its place in the file", async () => {
  const cases = /** @type {[object, object][]} */ ([
    [{ version: 1, maxChecks: 3, maxLive: 1 }, { version: 1, queues: { long: { slots: 3 } }, maxLive: 1 }],
    [{ version: 1, maxChecks: 3, queues: { short: { slots: 5 }, long: { minutes: 40 } } }, { version: 1, queues: { short: { slots: 5 }, long: { minutes: 40, slots: 3 } } }],
    [{ version: 1, maxChecks: 3, queues: { long: { slots: 1 } } }, { version: 1, queues: { long: { slots: 1 } } }],
    [{ version: 1, queues: null, maxChecks: 2 }, { version: 1, queues: { long: { slots: 2 } } }],
  ]);
  for (const [before, after] of cases) {
    const repo = await measuredRepo(before);
    const dry = await updated(repo, "--dry-run");
    const slots = validateConfig(before).queues.long.slots;
    assert.ok(dry.text.includes(`would move maxChecks to queues.long.slots (${slots})`), dry.text);
    const r = await updated(repo);
    assert.ok(r.text.includes(`\nmaxChecks moved to queues.long.slots (${slots})`), r.text);
    assert.equal(read(repo, "factory/project.json"), JSON.stringify(after, null, 4) + "\n");
    assert.deepEqual(validateConfig(after).queues, validateConfig(before).queues);
  }
});

/** @param {string} repo @param {string} name */
const claudeJson = (repo, name) => JSON.parse(read(repo, `.claude/${name}`));

test("init: what is only true on this machine goes into settings.local.json, which git ignores; the committed kit names no path of it", async () => {
  const repo = await makeRepo("my repo"), home = join(repo, "..");
  const local = { permissions: { allow: ["Bash(ls *)"], additionalDirectories: ["/mine"] }, model: "opus" };
  mkdirSync(join(repo, ".claude"), { recursive: true });
  writeFileSync(join(repo, ".claude/settings.local.json"), JSON.stringify(local));
  assert.equal(await main(["init", "--no-mod"], fakeCtx({ cwd: repo, home })), 0);
  const dirs = ["/mine", join(repo, "factory"), join(home, ".herdr/worktrees/my repo")];
  assert.deepEqual(claudeJson(repo, "settings.local.json"), { ...local, permissions: { ...local.permissions, additionalDirectories: dirs } });
  assert.equal(git(repo, "check-ignore", ".claude/settings.local.json").toString().trim(), ".claude/settings.local.json");
  git(repo, "add", "-A");
  for (const file of git(repo, "diff", "--cached", "--name-only", "-z").toString().split("\0").filter(Boolean))
    assert.ok(!read(repo, file).includes(home), file);
  assert.equal(await main(["update"], fakeCtx({ cwd: repo, home })), 0);
  assert.deepEqual(claudeJson(repo, "settings.local.json").permissions.additionalDirectories, dirs, "once");
});

test("update moves an older kit's paths of this machine out of the committed settings.json and keeps the human's", async () => {
  const repo = await makeRepo("my repo"), home = join(repo, "..");
  assert.equal(await main(["init", "--no-mod"], fakeCtx({ cwd: repo, home })), 0);
  const own = bandMarketplace(repo), source = { source: { source: "directory", path: join(repo, ".claude/plugins/factory-band") } };
  const now = claudeJson(repo, "settings.json");
  const old = (/** @type {object} */ more) => writeFileSync(join(repo, ".claude/settings.json"), JSON.stringify({ ...now,
    permissions: { ...now.permissions, additionalDirectories: ["../docs", join(repo, "factory"), join(home, ".herdr/worktrees/my repo")] }, ...more }));
  old({ extraKnownMarketplaces: { [own]: source, team: source }, enabledPlugins: { [`factory-band@${own}`]: true, "x@team": true } });
  const c = fakeCtx({ cwd: repo, home });
  assert.equal(await main(["update"], c), 0);
  assert.deepEqual(c.calls.filter((x) => x.cmd === "claude").at(-1)?.args, ["plugin", "uninstall", `factory-band@${own}`, "--scope", "project"]);
  let s = claudeJson(repo, "settings.json");
  assert.deepEqual([s.permissions.additionalDirectories, s.extraKnownMarketplaces, s.enabledPlugins], [["../docs"], { team: source }, { "x@team": true }]);
  // Another checkout's entries of an older kit go too, and the empty key the real `claude plugin uninstall` leaves.
  old({ extraKnownMarketplaces: { "factory-app-aaaaaa": source }, enabledPlugins: {} });
  assert.equal(await main(["update"], fakeCtx({ cwd: repo, home })), 0);
  s = claudeJson(repo, "settings.json");
  assert.deepEqual(["extraKnownMarketplaces" in s, "enabledPlugins" in s], [false, false]);
  // Nothing else in them: the keys go too. Without claude the band stays where it was installed.
  old({ extraKnownMarketplaces: { [own]: source }, enabledPlugins: { [`factory-band@${own}`]: true } });
  const gone = { claude: { plugin: { code: 127, stdout: "", stderr: "" } } };
  assert.equal(await main(["update"], fakeCtx({ cwd: repo, home, responses: gone })), 0);
  assert.deepEqual(claudeJson(repo, "settings.json").extraKnownMarketplaces, { [own]: source });
  assert.equal(await main(["update"], fakeCtx({ cwd: repo, home })), 0);
  s = claudeJson(repo, "settings.json");
  assert.deepEqual(["extraKnownMarketplaces" in s, "enabledPlugins" in s], [false, false]);
});

test("init stops before it writes anything when settings.local.json is no JSON object", async () => {
  for (const text of ["{ nope", "[]", '{"permissions":[]}', '{"permissions":{"additionalDirectories":"/x"}}']) {
    const repo = await makeRepo();
    mkdirSync(join(repo, ".claude"), { recursive: true });
    writeFileSync(join(repo, ".claude/settings.local.json"), text);
    const c = fakeCtx({ cwd: repo, home: join(repo, "..") });
    assert.equal(await main(["init", "--no-mod", "--json"], c), 1);
    assert.match(c.output.join(""), /settings\.local\.json/);
    assert.equal(existsSync(join(repo, "factory/project.json")), false);
  }
});

test("settings.local.json keeps its mode, and a new one is the human's alone", async () => {
  const repo = await makeRepo(), home = join(repo, ".."), path = join(repo, ".claude/settings.local.json");
  const mode = () => lstatSync(path).mode & 0o777;
  assert.equal(await main(["init", "--no-mod"], fakeCtx({ cwd: repo, home })), 0);
  assert.equal(mode(), 0o600);
  chmodSync(path, 0o640);
  assert.equal(await main(["update"], fakeCtx({ cwd: repo, home })), 0);
  assert.equal(mode(), 0o640);
  git(repo, "check-ignore", ".claude/settings.local.json.ab12cd34.tmp");
});

test("a settings.local.json that git tracks already: init and update say how to take it out", async () => {
  const repo = await makeRepo("my repo"), home = join(repo, "..");
  writeFiles(repo, { ".claude/settings.local.json": "{}" });
  // -f: the global gitignore of the machine may name the file.
  git(repo, "add", "-f", ".claude/settings.local.json");
  git(repo, "commit", "-q", "-m", "local settings");
  for (const args of [["init", "--no-mod"], ["update"]]) {
    const c = fakeCtx({ cwd: repo, home });
    assert.equal(await main(args, c), 0);
    assert.match(c.output.join("\n"), /^warning: git tracks \.claude\/settings\.local\.json, .*git rm --cached \.claude\/settings\.local\.json/m);
  }
});
