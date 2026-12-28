// @ts-check
// factory manager hint: Claude Code runs this on SessionStart (startup, resume, clear). After a
// /clear the fresh session does not know it is the factory manager and may plan a feature with a
// generic skill. When HC_TERMINAL_ID is the managerAddress in factory/board.json, this prints a
// short hint as additionalContext. An agent whose session came back after a restart, in a job or task
// worktree, is told to wait and to look at its state first, also when the human types there. In every
// other case it prints nothing. It never denies and always exits 0.
import { lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

const MAX_BOARD = 1024 * 1024;
const HINT = "This session is the factory manager of this repo: run /factory first, and send feature requests "
  + "through /factory (discover, capability or a job), not through other planning skills.";
const RESTARTED = "Your terminal was restarted. Wait for a message. Before you do anything else, run factory job state and follow it.";
const say = (/** @type {string} */ text) =>
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } }));

/** Whether this is a job or task worktree (their folders are named so, and `.git` is a file there). @param {string} dir */
function isAgentWorktree(dir) {
  try { return basename(dir).startsWith("factory-") && lstatSync(join(dir, ".git")).isFile(); } catch { return false; }
}
/** @returns {boolean} */
function isManager() {
  const terminal = process.env.HC_TERMINAL_ID;
  const dir = process.env.CLAUDE_PROJECT_DIR;
  if (!terminal || !dir) return false;
  try {
    const file = join(dir, "factory/board.json");
    // A symlink or a huge file is not read: agents can write in factory/.
    const st = lstatSync(file);
    return st.isFile() && st.size <= MAX_BOARD && JSON.parse(readFileSync(file, "utf8"))?.managerAddress === terminal;
  } catch { return false; } // no board, a broken board: stay silent
}

if (isManager()) say(HINT);
else {
  let source = "";
  try { source = JSON.parse(readFileSync(0, "utf8"))?.source; } catch { /* no event: stay silent */ }
  if (source === "resume" && isAgentWorktree(process.env.CLAUDE_PROJECT_DIR ?? "")) say(RESTARTED);
}
