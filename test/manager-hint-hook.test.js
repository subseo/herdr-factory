// The manager hint: a SessionStart hook that tells the manager's own session it is the manager.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../templates/claude/hooks/factory-manager-hint.mjs", import.meta.url));

/** A repo folder with an optional board.json text. @param {string|null} board */
function repoWith(board) {
  const repo = mkdtempSync(join(tmpdir(), "fx-hint-"));
  mkdirSync(join(repo, "factory"));
  if (board !== null) writeFileSync(join(repo, "factory/board.json"), board);
  return repo;
}
/** @param {string} repo @param {string|undefined} terminal @param {string} [input] */
function run(repo, terminal, input = JSON.stringify({ hook_event_name: "SessionStart", source: "clear" })) {
  /** @type {Record<string, string>} */
  const env = { PATH: process.env.PATH ?? "", CLAUDE_PROJECT_DIR: repo };
  if (terminal !== undefined) env.HC_TERMINAL_ID = terminal;
  const r = spawnSync(process.execPath, [SCRIPT], { input, env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  return r.stdout;
}

test("the manager's terminal gets the hint as additionalContext", () => {
  const out = JSON.parse(run(repoWith('{"managerAddress":"t9","jobs":{}}'), "t9"));
  assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
  assert.ok(out.hookSpecificOutput.additionalContext.includes("This session is the factory manager of this repo: run /factory first"));
  assert.ok(out.hookSpecificOutput.additionalContext.includes("not through other planning skills"));
});

test("it stays silent for every other case", () => {
  assert.equal(run(repoWith('{"managerAddress":"t9"}'), "t1"), "");
  assert.equal(run(repoWith('{"managerAddress":"t9"}'), undefined), "");
  assert.equal(run(repoWith('{"managerAddress":"t9"}'), ""), "");
  assert.equal(run(repoWith(null), "t9"), "");
  assert.equal(run(repoWith("{broken"), "t9"), "");
  assert.equal(run(repoWith('{"managerAddress":null}'), "t9"), "");
});

test("a board.json that is a symlink or over 1 MB is not read", () => {
  const repo = repoWith(null);
  const real = join(repo, "real.json");
  writeFileSync(real, '{"managerAddress":"t9"}');
  symlinkSync(real, join(repo, "factory/board.json"));
  assert.equal(run(repo, "t9"), "");
  const big = repoWith(JSON.stringify({ managerAddress: "t9", pad: "x".repeat(1_100_000) }));
  assert.equal(run(big, "t9"), "");
});

test("without CLAUDE_PROJECT_DIR it is silent", () => {
  const r = spawnSync(process.execPath, [SCRIPT], { input: "{}", env: { PATH: process.env.PATH ?? "", HC_TERMINAL_ID: "t9" }, encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});

/** A folder as an agent's worktree has it: `.git` is a file. @param {string} name @param {boolean} [worktree] */
function folder(name, worktree = true) {
  const dir = join(mkdtempSync(join(tmpdir(), "fx-hint-")), name);
  mkdirSync(join(dir, "factory"), { recursive: true });
  if (worktree) writeFileSync(join(dir, ".git"), "gitdir: /x/.git/worktrees/y\n");
  else mkdirSync(join(dir, ".git"));
  return dir;
}
const event = (/** @type {string} */ source) => JSON.stringify({ hook_event_name: "SessionStart", source });

test("AC12 an agent whose session came back in a job or task worktree is told to wait and to look at its state first", () => {
  for (const name of ["factory-001-export", "factory-001-export-t1-contract"]) for (const terminal of ["t1", undefined]) {
    const out = JSON.parse(run(folder(name), terminal, event("resume")));
    assert.deepEqual(out.hookSpecificOutput, { hookEventName: "SessionStart",
      additionalContext: "Your terminal was restarted. Wait for a message. Before you do anything else, run factory job state and follow it." });
  }
});
test("AC12 every other start is silent: a new session, a clear, another folder, the main checkout, an unreadable event", () => {
  assert.equal(run(folder("factory-001-export"), "t1", event("startup")), "");
  assert.equal(run(folder("factory-001-export"), "t1", event("clear")), "");
  assert.equal(run(folder("my-feature"), "t1", event("resume")), "");
  assert.equal(run(folder("factory-x", false), "t1", event("resume")), "");
  assert.equal(run(folder("factory-001-export"), "t1", "{broken"), "");
  assert.equal(run(folder("factory-001-export"), "t1", ""), "");
});
test("AC12 the manager's session gets its own hint also after a restart, never both", () => {
  const repo = folder("factory-x", false);
  writeFileSync(join(repo, "factory/board.json"), '{"managerAddress":"t9"}');
  assert.match(run(repo, "t9", event("resume")), /^\{"hookSpecificOutput":\{"hookEventName":"SessionStart","additionalContext":"This session is the factory manager[^{}]*"\}\}$/);
});
