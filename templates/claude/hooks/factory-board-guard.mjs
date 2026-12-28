// @ts-check
// PreToolUse hook of the factory: denies Write, Edit, MultiEdit and NotebookEdit (and Codex's
// apply_patch) on factory/board.json in agent sessions, so a design pick, approvedFix or stage can't
// be faked by writing the file. Claude Code, pi (through pi-code, which has no permission rules) and
// Codex (from the main checkout's .codex/hooks.json) run it.
// An agent session is a subagent (agent_id, PI_CODE_SUBAGENT=1) or a session whose project folder
// is not a main checkout (a git worktree has a .git file). It does not compare HC_TERMINAL_ID with
// managerAddress: after a reboot the new manager sets its own address with `factory manager claim`.
// Bash writes (redirects, sed -i, scripts) are not covered: this stops mistakes, not a determined agent.
// It fails closed: an error while the target is checked denies. Only unreadable input passes.

import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const REASON = "Only the manager changes factory/board.json, through factory commands: report to the manager instead.";
const TOOLS = new Set(["write", "edit", "multiedit", "notebookedit", "apply_patch"]);
// The file headers of a Codex patch; each names a path the patch writes, deletes or moves to.
const PATCH_HEADER = /^\*\*\* (?:Update File|Add File|Delete File|Move to): (.+)$/;
/** The board, and the copy the CLI goes on with when the board is broken. */
const BOARDS = ["/factory/board.json", "/factory/log/board.last.json"];

/** @param {unknown} v @returns {v is string} */
const text = (v) => typeof v === "string" && v !== "";

/**
 * The real path of a file that may not exist yet: its own real path when it exists, else the real
 * path of the nearest existing folder above it plus the rest (Write creates missing folders).
 * A dangling symlink throws. @param {string} abs @returns {string}
 */
function realPath(abs) {
  if (lstatSync(abs, { throwIfNoEntry: false })) return realpathSync(abs);
  const parent = dirname(abs);
  return parent === abs ? abs : join(realPath(parent), basename(abs));
}

/** @param {any} event @param {string} target @returns {boolean} */
function targetsBoard(event, target) {
  const abs = resolve(text(event.cwd) ? event.cwd : process.cwd(), target);
  return [abs, realPath(abs)].some((p) => BOARDS.some((b) => p.endsWith(b)));
}

/**
 * Every path a Codex apply_patch names in its file headers. No header at all: null (the patch
 * can't be read, so the caller decides on the raw text).
 * @param {any} input @returns {string[]|null}
 */
function patchTargets(input) {
  /** @type {string} */
  const patch = text(input.command) ? input.command : text(input.input) ? input.input : "";
  // Codex trims every line before it matches a header, so an indented header counts too.
  const paths = patch.split(/\r?\n/).map((l) => PATCH_HEADER.exec(l.trim())?.[1]?.trim()).filter(text);
  return paths.length ? paths : null;
}

/** @param {any} event @returns {boolean} */
function isBoard(event) {
  const input = event.tool_input ?? {};
  if (event.tool_name.toLowerCase() === "apply_patch") {
    const paths = patchTargets(input);
    // Unreadable but naming the board: fail closed.
    if (paths === null) return /board(\.last)?\.json/.test(JSON.stringify(input));
    return paths.some((p) => targetsBoard(event, p));
  }
  const target = [input.file_path, input.notebook_path, input.path].find(text);
  return target !== undefined && targetsBoard(event, target);
}

/** A subagent, or a session outside a main checkout. @param {any} event @returns {boolean} */
function isAgent(event) {
  if (text(event.agent_id) || process.env.PI_CODE_SUBAGENT === "1") return true;
  const project = text(process.env.CLAUDE_PROJECT_DIR) ? process.env.CLAUDE_PROJECT_DIR : text(event.cwd) ? event.cwd : undefined;
  if (project === undefined) return true;
  return !(statSync(join(project, ".git"), { throwIfNoEntry: false })?.isDirectory() ?? false);
}

let input = "";
for await (const chunk of process.stdin) input += chunk;
/** @type {any} */
let event = null;
try { event = JSON.parse(input); } catch { /* unreadable: pass */ }
if (event !== null && typeof event === "object" && typeof event.tool_name === "string" && TOOLS.has(event.tool_name.toLowerCase())) {
  /** Fails closed: an error while the target is checked denies. */
  let deny;
  try { deny = isBoard(event) && isAgent(event); } catch { deny = true; }
  if (deny)
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse",
      permissionDecision: "deny", permissionDecisionReason: REASON } }));
}
