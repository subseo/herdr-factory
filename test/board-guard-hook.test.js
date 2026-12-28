import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../templates/claude/hooks/factory-board-guard.mjs", import.meta.url));
const DENY = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
  permissionDecisionReason: "Only the manager changes factory/board.json, through factory commands: report to the manager instead." } });

// R: a main checkout (a .git folder) with a board; W: a job worktree of it (a .git file), next to it.
const base = realpathSync(mkdtempSync(join(tmpdir(), "fx-board-guard-")));
const R = join(base, "r");
const W = join(base, "w");
mkdirSync(join(R, ".git", "worktrees", "w"), { recursive: true });
mkdirSync(join(R, "factory", "jobs", "001-login", "status"), { recursive: true });
const BOARD = join(R, "factory", "board.json");
writeFileSync(BOARD, JSON.stringify({ version: 1, managerAddress: "t1c0", jobs: [] }));
mkdirSync(join(W, "factory"), { recursive: true });
writeFileSync(join(W, ".git"), `gitdir: ${R}/.git/worktrees/w\n`);
writeFileSync(join(W, "factory", "board.json"), "{}");
symlinkSync(BOARD, join(W, "b.json"));
symlinkSync(join(R, "factory"), join(W, "rfactory"));
symlinkSync(join(R, "factory", "gone", "x.json"), join(W, "dangling.json"));

/**
 * Runs the hook like Claude Code and pi-code do: the event as JSON on stdin, with only the
 * environment the case names (the developer's own CLAUDE_PROJECT_DIR must not leak in).
 * @param {object|string} payload @param {Record<string, string>} [env] @param {string} [cwd]
 */
function runHook(payload, env = {}, cwd = base) {
  const input = typeof payload === "string" ? payload : JSON.stringify(payload);
  const r = spawnSync(process.execPath, [SCRIPT], { input, cwd, env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  return r.stdout;
}
/** @param {string} tool @param {Record<string, any>} input @param {Record<string, any>} [extra] */
const event = (tool, input, extra = {}) => ({ hook_event_name: "PreToolUse", session_id: "s1", tool_name: tool, tool_input: input, ...extra });
const inW = { CLAUDE_PROJECT_DIR: W };
const inR = { CLAUDE_PROJECT_DIR: R };

test("AC11 a worktree session's Write on the main checkout's board is denied", () => {
  assert.equal(runHook(event("Write", { file_path: BOARD, content: "{}" }), inW), DENY);
});

test("AC11 Edit, MultiEdit and NotebookEdit on the board are denied too", () => {
  assert.equal(runHook(event("Edit", { file_path: BOARD, old_string: "a", new_string: "b" }), inW), DENY);
  assert.equal(runHook(event("MultiEdit", { file_path: BOARD, edits: [{ old_string: "a", new_string: "b" }] }), inW), DENY);
  assert.equal(runHook(event("NotebookEdit", { notebook_path: BOARD, new_source: "x" }), inW), DENY);
});

test("AC11 a board path inside the worktree is denied", () => {
  assert.equal(runHook(event("Write", { file_path: join(W, "factory", "board.json"), content: "{}" }), inW), DENY);
});

test("the copy that stands in for a broken board is guarded like it", () => {
  assert.equal(runHook(event("Write", { file_path: join(dirname(BOARD), "log", "board.last.json"), content: "{}" }), inW), DENY);
});

test("AC12 a subagent (agent_id) in the main checkout is denied", () => {
  const e = event("Edit", { file_path: BOARD, old_string: "a", new_string: "b" },
    { agent_id: "a1b2", agent_type: "factory-capability-planner" });
  assert.equal(runHook(e, inR), DENY);
});

test("AC12 a pi subagent (PI_CODE_SUBAGENT=1) in the main checkout is denied", () => {
  assert.equal(runHook(event("Write", { file_path: BOARD, content: "{}" }), { ...inR, PI_CODE_SUBAGENT: "1" }), DENY);
});

test("AC13 the manager's own session in the main checkout may write the board", () => {
  const e = event("Edit", { file_path: BOARD, old_string: "a", new_string: "b" });
  assert.equal(runHook(e, { ...inR, HC_TERMINAL_ID: "t1c0" }), "");
});

test("AC13 a takeover (HC_TERMINAL_ID is not managerAddress yet) may write the board", () => {
  const e = event("Edit", { file_path: BOARD, old_string: "\"t1c0\"", new_string: "\"t5new\"" });
  assert.equal(runHook(e, { ...inR, HC_TERMINAL_ID: "t5new" }), "");
  assert.match(readFileSync(BOARD, "utf8"), /t1c0/, "the hook never touches the file");
});

test("AC13 an empty agent_id is no subagent marker", () => {
  assert.equal(runHook(event("Write", { file_path: BOARD, content: "{}" }, { agent_id: "" }), inR), "");
});

test("AC14 a relative path with . and .. resolved against the event's cwd is denied", () => {
  assert.equal(runHook(event("Write", { file_path: "../r/factory/./board.json", content: "{}" }, { cwd: W }), inW), DENY);
});

test("AC14 a symlink to the board is denied", () => {
  assert.equal(runHook(event("Write", { file_path: join(W, "b.json"), content: "{}" }), inW), DENY);
});

test("AC14 a new file in a folder that is a symlink to factory/ counts as the board", () => {
  assert.equal(runHook(event("Write", { file_path: join(W, "rfactory", "board.json"), content: "{}" }), inW), DENY);
});

test("AC14 other factory files pass", () => {
  for (const file of [join(R, "factory", "backlog.md"), join(R, "factory", "jobs", "001-login", "status", "lead.json"),
    join(R, "factory", "board.json.bak")])
    assert.equal(runHook(event("Write", { file_path: file, content: "x" }), inW), "", file);
});

test("AC14 Read and Bash on the board pass (Bash writes are out of scope)", () => {
  assert.equal(runHook(event("Read", { file_path: BOARD }), inW), "");
  assert.equal(runHook(event("Bash", { command: `echo {} > ${BOARD}` }), inW), "");
});

test("AC14 a Write into a folder that does not exist yet passes", () => {
  assert.equal(runHook(event("Write", { file_path: join(W, "new", "dir", "x.md"), content: "x" }), inW), "");
});

test("AC15 pi-code's translated Write is denied", () => {
  assert.equal(runHook({ tool_name: "Write", tool_input: { file_path: BOARD, content: "{}" } }, inW), DENY);
});

test("AC15 a raw pi edit with path is denied", () => {
  const e = { tool_name: "edit", cwd: W, tool_input: { path: BOARD, edits: [{ oldText: "a", newText: "b" }] } };
  assert.equal(runHook(e, inW), DENY);
  assert.equal(runHook({ tool_name: "write", tool_input: { path: BOARD, content: "{}" } }, inW), DENY);
});

test("AC16 unreadable input passes", () => {
  assert.equal(runHook("not json", inW), "");
  assert.equal(runHook("null", inW), "");
  assert.equal(runHook({ tool_name: "Write" }, inW), "");
});

test("AC16 no project folder at all is denied", () => {
  assert.equal(runHook(event("Write", { file_path: BOARD, content: "{}" })), DENY);
});

test("AC16 a Write without file_path passes", () => {
  assert.equal(runHook(event("Write", { content: "{}" }), inW), "");
});

test("AC16 a dangling symlink as target is denied (fail closed)", () => {
  assert.equal(runHook(event("Write", { file_path: join(W, "dangling.json"), content: "{}" }), inW), DENY);
});

test("AC16 a project folder without .git is denied", () => {
  assert.equal(runHook(event("Write", { file_path: BOARD, content: "{}" }), { CLAUDE_PROJECT_DIR: join(base, "nowhere") }), DENY);
});

test("AC16 the event's cwd is the project folder when CLAUDE_PROJECT_DIR is not set", () => {
  assert.equal(runHook(event("Write", { file_path: BOARD, content: "{}" }, { cwd: R })), "");
  assert.equal(runHook(event("Write", { file_path: BOARD, content: "{}" }, { cwd: W })), DENY);
});

// Codex: edits come as apply_patch with the patch text in tool_input.command; no CLAUDE_PROJECT_DIR.
/** @param {string} patch @param {string} cwd */
const patchEvent = (patch, cwd) => event("apply_patch", { command: patch }, { cwd, turn_id: "t1" });
/** @param {string[]} body */
const patch = (...body) => ["*** Begin Patch", ...body, "*** End Patch"].join("\n");

test("codex: apply_patch that updates the main checkout's board from a worktree is denied", () => {
  assert.equal(runHook(patchEvent(patch(`*** Update File: ${BOARD}`, "@@", "-{}", "+{\"x\":1}"), W)), DENY);
});

test("codex: Add File (relative to cwd), Delete File and Move to on a board are denied", () => {
  assert.equal(runHook(patchEvent(patch("*** Add File: factory/board.json", "+{}"), W)), DENY);
  assert.equal(runHook(patchEvent(patch(`*** Delete File: ${BOARD}`), W)), DENY);
  assert.equal(runHook(patchEvent(patch("*** Update File: src/a.js", "*** Move to: rfactory/board.json", "@@", "-a", "+b"), W)), DENY);
});

test("codex: a CRLF patch whose second file is the board is denied; one touching only src passes", () => {
  assert.equal(runHook(patchEvent(patch("*** Update File: src/a.js", "@@", "-a", "+b", `*** Update File: ${BOARD}`, "@@", "-{}", "+[]").replaceAll("\n", "\r\n"), W)), DENY);
  assert.equal(runHook(patchEvent(patch("*** Update File: src/a.js", "@@", "-a", "+b"), W)), "");
});

test("codex: the main checkout's own session may patch the board", () => {
  assert.equal(runHook(patchEvent(patch(`*** Update File: ${BOARD}`, "@@", "-{}", "+[]"), R)), "");
});

test("codex: a patch text that names the board without a readable header is denied", () => {
  assert.equal(runHook(patchEvent("*** Begin Patch\n*** Frobnicate: factory/board.json\n*** End Patch", W)), DENY);
  assert.equal(runHook(event("apply_patch", { input: "factory/board.json" }, { cwd: W })), DENY);
});

test("codex: a subagent (agent_id) patching the board in the main checkout is denied", () => {
  assert.equal(runHook(event("apply_patch", { command: patch(`*** Update File: ${BOARD}`) }, { cwd: R, agent_id: "019a", agent_type: "factory-code-reviewer" })), DENY);
});

test("review: indented or tabbed patch headers (Codex trims them) on the board are denied", () => {
  assert.equal(runHook(patchEvent(patch("*** Add File: x.txt", "+x", `  *** Update File: ${BOARD}`, "@@", "-{}", "+[]"), W)), DENY);
  assert.equal(runHook(patchEvent(patch("*** Update File: src/a.js", "\t*** Move to: factory/board.json", "@@", "-a", "+b"), W)), DENY);
});
