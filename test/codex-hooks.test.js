// .codex/hooks.json in the main checkout: Codex loads hooks only there, and they run the kit's scripts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { CODEX_LOG_EVENTS, codexHookCommand, codexHookGaps, foreignCodexHooks, mergeCodexHooks } from "../src/kit/codex-hooks.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { git, makeRepo } from "./helpers/git-repo.js";

const NO_PUSH = codexHookCommand("factory-no-push.mjs");
const GUARD = codexHookCommand("factory-board-guard.mjs");
const LOG = codexHookCommand("factory-log.mjs");
const READ_ONLY = codexHookCommand("factory-read-only.mjs");
/** The hooks.json the factory writes into an empty file. */
const OURS = {
  hooks: {
    PreToolUse: [
      { matcher: "^Bash$", hooks: [{ type: "command", command: NO_PUSH, timeout: 10 }] },
      { matcher: "^apply_patch$", hooks: [{ type: "command", command: GUARD, timeout: 10 }] },
      { matcher: "^(Bash|apply_patch)$", hooks: [{ type: "command", command: READ_ONLY, timeout: 10 }] },
    ],
    ...Object.fromEntries(CODEX_LOG_EVENTS.map((e) => [e, [{ hooks: [{ type: "command", command: LOG, timeout: 10 }] }]])),
  },
};
const read = (/** @type {string} */ repo) => readFileSync(join(repo, ".codex/hooks.json"), "utf8");

test("the command runs the worktree's copy of the script and tells it the harness", () => {
  assert.equal(codexHookCommand("factory-log.mjs"), 'node "$(git rev-parse --path-format=absolute --git-common-dir)/../.claude/hooks/factory-log.mjs" codex');
  assert.deepEqual(CODEX_LOG_EVENTS, ["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop", "SubagentStart", "SubagentStop", "SessionEnd"]);
});

test("mergeCodexHooks: an empty file gets exactly our entries; twice changes nothing", () => {
  assert.deepEqual(mergeCodexHooks({}), OURS);
  assert.deepEqual(mergeCodexHooks(mergeCodexHooks({})), OURS);
});

test("mergeCodexHooks keeps the user's entries first and other top-level fields", () => {
  const mine = { matcher: "^Bash$", hooks: [{ type: "command", command: "echo hi" }] };
  const merged = mergeCodexHooks({ description: "mine", hooks: { PreToolUse: [mine], Interrupt: [] } });
  assert.equal(merged.description, "mine");
  assert.deepEqual(merged.hooks.PreToolUse, [mine, ...OURS.hooks.PreToolUse]);
  assert.deepEqual(merged.hooks.Interrupt, []);
});

test("codexHookGaps names what is missing; foreignCodexHooks names other commands", () => {
  assert.deepEqual(codexHookGaps(OURS), []);
  const partial = structuredClone(OURS);
  partial.hooks.PreToolUse = partial.hooks.PreToolUse.slice(0, 1);
  delete (/** @type {any} */ (partial.hooks)).Stop;
  assert.deepEqual(codexHookGaps(partial), ["PreToolUse factory-board-guard.mjs", "PreToolUse factory-read-only.mjs", "Stop factory-log.mjs"]);
  assert.deepEqual(codexHookGaps({}).length, 3 + CODEX_LOG_EVENTS.length);
  const foreign = mergeCodexHooks({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "node '/x/.codex/hooks/factory-no-push.mjs'" }] }] } });
  assert.deepEqual(foreignCodexHooks(foreign), ["node '/x/.codex/hooks/factory-no-push.mjs'"]);
  assert.deepEqual(foreignCodexHooks(OURS), []);
});

test("factory init writes .codex/hooks.json; update keeps a user entry and adds ours once", async () => {
  const repo = await makeRepo();
  const ctx = () => fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.equal(await main(["init", "--no-mod"], ctx()), 0);
  assert.deepEqual(JSON.parse(read(repo)), OURS);
  const mine = { matcher: "^Bash$", hooks: [{ type: "command", command: "echo hi" }] };
  writeFileSync(join(repo, ".codex/hooks.json"), JSON.stringify({ hooks: { PreToolUse: [mine] } }));
  for (let i = 0; i < 2; i++) assert.equal(await main(["update"], ctx()), 0);
  const pre = JSON.parse(read(repo)).hooks.PreToolUse;
  assert.deepEqual(pre, [mine, ...OURS.hooks.PreToolUse]);
});

test("a .codex/hooks.json that is not JSON or has a non-array event stops update, byte-equal", async () => {
  for (const text of ["{ not json", JSON.stringify({ hooks: { PreToolUse: {} } }), JSON.stringify({ hooks: [] })]) {
    const repo = await makeRepo("my repo", { ".codex/hooks.json": text });
    const c = fakeCtx({ cwd: repo, home: join(repo, "..") });
    assert.equal(await main(["init", "--no-mod"], c), 1, text);
    assert.match(c.errors.join("\n"), /\.codex\/hooks\.json/);
    assert.equal(read(repo), text);
    assert.ok(!existsSync(join(repo, ".claude/settings.json")), "nothing else written");
  }
});

test("a symlinked .codex/hooks.json is refused", async () => {
  const repo = await makeRepo();
  mkdirSync(join(repo, ".codex"));
  writeFileSync(join(repo, "elsewhere.json"), "{}");
  symlinkSync(join(repo, "elsewhere.json"), join(repo, ".codex/hooks.json"));
  const c = fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.notEqual(await main(["init", "--no-mod"], c), 0);
  assert.match(c.errors.join("\n"), /\.codex\/hooks\.json/);
  assert.equal(readFileSync(join(repo, "elsewhere.json"), "utf8"), "{}");
});

test("review: the hook command runs the main checkout's script, also from a linked worktree", async () => {
  const repo = await makeRepo("hooks main", { ".claude/hooks/x.mjs": "console.log('main')\n" });
  const wt = join(mkdtempSync(join(tmpdir(), "fx-wt-")), "wt");
  git(repo, "worktree", "add", "-q", "-b", "w", wt);
  writeFileSync(join(wt, ".claude/hooks/x.mjs"), "console.log('worktree copy')\n");
  for (const cwd of [repo, wt, join(wt, ".claude")]) {
    const r = spawnSync("sh", ["-c", codexHookCommand("x.mjs")], { cwd, encoding: "utf8" });
    assert.equal(r.stdout, "main\n", cwd);
  }
});
