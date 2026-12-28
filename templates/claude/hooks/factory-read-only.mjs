// @ts-check
// PreToolUse hook in the frontmatter of factory-recon and factory-capability-planner. Both are
// subagents of the manager: they get the project's Bash(factory *) allow and pass the manager
// check, so text in the code they read could make them run `factory approve`. This lets a Bash
// command through only when it is one plain read-only command; everything else is denied. An
// allow-list, not a deny-list: no shell or glob character outside quotes, no `$` or backtick inside
// double quotes, and the first words fixed. The planner's frontmatter also runs it on Write and
// Edit: text in the code could make it write `.git/config` (core.fsmonitor), which the next allowed
// `git diff` runs. Only capability documents in the main checkout may be written, tracked or not
// (any cap-*.md, not only the planner's own): only `factory capability approve` commits an edit,
// after the human saw it; `factory merge` commits Status done on git's text and warns about the
// rest. Only unreadable hook input passes; any doubt about a path denies.
// Under Codex (argument `codex`, from the main checkout's .codex/hooks.json for every agent) roles
// have no hooks of their own: the script acts only on an event whose agent_type is one of the two,
// and reads Codex's apply_patch: recon may patch nothing, the planner only Add or Update capability
// documents (every file header of the patch).

import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const REASON = "This agent reads only: run one plain command – git log, show, ls-files, ls-tree, blame, diff or shortlog, "
  + "ls or wc – without pipes, redirects, ;, &&, $(…), unquoted globs or braces, or git options before the subcommand.";
const GIT = new Set(["log", "show", "ls-files", "ls-tree", "blame", "diff", "shortlog"]);
const COMMANDS = new Set(["git", "ls", "wc"]);
// git options that write a file or run a program; git also takes any unambiguous start of a long option.
const GIT_DENIED = ["output", "ext-diff"];
/** @param {string} word */
const deniedOption = (word) => {
  const name = word.startsWith("--") ? word.slice(2).split("=")[0] : "";
  return name !== "" && GIT_DENIED.some((o) => o.startsWith(name));
};
// What may stand outside quotes: no ; & | < > $ ` ( ) \ ! or newline, and no { } * ? [ ]: bash
// expands braces and globs after this check, so `{--output=x,-1}` or a file named --output=x
// would turn into an option. A glob pattern for git goes in quotes (git expands pathspecs itself).
const PLAIN = /[A-Za-z0-9_./:=,@+%^~#-]/;

/**
 * The command's words, or null when it is not one plain command.
 * @param {string} command @returns {string[]|null}
 */
function words(command) {
  /** @type {string[]} */
  const out = [];
  let word = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === " " || ch === "\t") { if (word !== null) out.push(word); word = null; continue; }
    if (ch === "'" || ch === '"') {
      const end = command.indexOf(ch, i + 1);
      if (end < 0) return null;
      const inner = command.slice(i + 1, end);
      if (inner.includes("\n") || (ch === '"' && /[$`\\!]/.test(inner))) return null;
      word = (word ?? "") + inner;
      i = end;
      continue;
    }
    if (!PLAIN.test(ch)) return null;
    word = (word ?? "") + ch;
  }
  if (word !== null) out.push(word);
  return out;
}

/** @param {unknown} command @returns {boolean} */
function allowed(command) {
  if (typeof command !== "string") return false;
  const w = words(command);
  if (!w || !w.length || !COMMANDS.has(w[0])) return false;
  if (w[0] !== "git") return true;
  return GIT.has(w[1] ?? "") && !w.some(deniedOption);
}

const WRITE_REASON = "This agent writes only capability documents. Use REPO/factory/capabilities/cap-<name>.md (an absolute "
  + "path in the main checkout, without `..`): a plain file or a new one, no link.";
const WRITES = new Set(["write", "edit", "multiedit", "notebookedit"]);
const CAP_FILE = /^cap-[a-z0-9-]+\.md$/;

/** @param {string} cwd @param {string[]} args @returns {string} git's output, trimmed; throws when git fails */
const gitOut = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/** A path that exists as anything but a real folder. @param {string} path */
function notFolder(path) {
  try { return !lstatSync(path).isDirectory(); } catch (e) { return /** @type {NodeJS.ErrnoException} */ (e).code !== "ENOENT"; }
}

/**
 * Whether the planner may write this file. Throws on anything unexpected; the caller denies then.
 * @param {unknown} cwd @param {unknown} filePath @returns {boolean}
 */
function writable(cwd, filePath) {
  if (typeof cwd !== "string" || !isAbsolute(cwd) || typeof filePath !== "string" || filePath === "") return false;
  if (filePath.split(/[\\/]/).includes("..")) return false;
  // git gives the real path of the checkout; cwd must be its top level, and the main one, not a linked worktree.
  const [top, gitDir, commonDir] = gitOut(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir",
    "--git-common-dir"]).split("\n");
  if (!top || realpathSync(cwd) !== top || !gitDir || gitDir !== commonDir) return false;
  const base = resolve(cwd);
  const abs = resolve(base, filePath);
  // An absolute path may name the checkout through cwd's own spelling (a linked parent folder).
  const rel = abs.startsWith(`${base}/`) ? abs.slice(base.length + 1) : abs.startsWith(`${top}/`) ? abs.slice(top.length + 1) : null;
  const parts = rel?.split("/") ?? [];
  if (parts.length !== 3 || parts[0] !== "factory" || parts[1] !== "capabilities" || !CAP_FILE.test(parts[2])) return false;
  // A linked factory or capabilities folder would take the write somewhere else.
  if (notFolder(join(top, "factory")) || notFolder(join(top, "factory/capabilities"))) return false;
  const file = join(top, rel ?? "");
  try {
    const st = lstatSync(file);
    return st.isFile() && st.nlink === 1;
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== "ENOENT") throw e;
    return true;
  }
}

/** The field the tool writes: notebook_path for NotebookEdit, file_path for the others.
 *  @param {string} tool @param {unknown} cwd @param {Record<string, unknown>|undefined} toolInput */
function writeAllowed(tool, cwd, toolInput) {
  try { return writable(cwd, tool === "notebookedit" ? toolInput?.notebook_path : toolInput?.file_path); } catch { return false; }
}

let input = "";
for await (const chunk of process.stdin) input += chunk;
/** @type {any} */
let event = null;
try { event = JSON.parse(input); } catch { /* unreadable: pass */ }
const tool = event !== null && typeof event === "object" && typeof event.tool_name === "string" ? event.tool_name.toLowerCase() : "";
/** @param {string} reason */
const deny = (reason) => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse",
  permissionDecision: "deny", permissionDecisionReason: reason } }));
const CODEX_AGENTS = new Set(["factory-recon", "factory-capability-planner"]);
// Codex trims every patch line (Rust trim: every Unicode space, U+0085 too) before it matches a header.
const SPACES = /^\p{White_Space}+|\p{White_Space}+$/gu;
const FILE_HEADER = /^\*\*\* (Update File|Add File): (.+)$/;
const FRAME = new Set(["*** Begin Patch", "*** End Patch", "*** End of File"]);

/**
 * Whether the planner may apply this Codex patch: only Add or Update of capability documents. Any other
 * `***` line (Delete, Move to, one Codex may learn later) denies. The path is taken as Codex takes it
 * (not trimmed again), so ` factory/…` is no capability document.
 * @param {unknown} cwd @param {unknown} patch
 */
function patchAllowed(cwd, patch) {
  if (typeof patch !== "string") return false;
  const lines = patch.split(/\r?\n/).map((l) => l.replace(SPACES, "")).filter((l) => l.startsWith("***") && !FRAME.has(l));
  if (!lines.length) return false;
  try {
    return lines.every((l) => { const m = FILE_HEADER.exec(l); return m !== null && writable(cwd, m[2]); });
  } catch { return false; }
}

if (process.argv[2] === "codex") {
  const agent = event !== null && typeof event === "object" ? event.agent_type : undefined;
  if (typeof agent === "string" && CODEX_AGENTS.has(agent)) {
    if (tool === "bash" && !allowed(event.tool_input?.command)) deny(REASON);
    else if (tool === "apply_patch" && (agent === "factory-recon" || !patchAllowed(event.cwd, event.tool_input?.command ?? event.tool_input?.input)))
      deny(agent === "factory-recon" ? REASON : WRITE_REASON);
  }
} else if (tool === "bash" && !allowed(event.tool_input?.command)) deny(REASON);
else if (WRITES.has(tool) && !writeAllowed(tool, event.cwd, event.tool_input)) deny(WRITE_REASON);
