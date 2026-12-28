// The read-only hook of factory-recon and the capability planner: one plain read-only command passes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { linkSync, mkdtempSync, readFileSync, renameSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { git, makeRepo, writeFiles } from "./helpers/git-repo.js";

const SCRIPT = fileURLToPath(new URL("../templates/claude/hooks/factory-read-only.mjs", import.meta.url));

/** Runs the hook like Claude Code does: the event as JSON on stdin. @param {object|string} payload */
function runHook(payload, /** @type {string[]} */ args = []) {
  const input = typeof payload === "string" ? payload : JSON.stringify(payload);
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { input, env: { PATH: process.env.PATH ?? "" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  return r.stdout;
}
/** @param {unknown} command @param {string} [tool] */
const bash = (command, tool = "Bash") =>
  runHook({ hook_event_name: "PreToolUse", session_id: "s1", agent_id: "a1", agent_type: "factory-recon", tool_name: tool, tool_input: { command } });

const ALLOWED = ["git log --oneline -50", "git log --since=\"2 weeks ago\" --format=%h%x09%s -- src/", "git ls-files",
  "git ls-files 'src/*.ts'", "git show HEAD:package.json", "git show --stat HEAD~3", "git ls-tree -r --name-only HEAD",
  "git blame -L 10,20 src/app.ts", "git diff HEAD~5 --stat", "git shortlog -sn", "git log --grep=\"a|b; c\"",
  "git show --output-indicator-new=+ HEAD", "ls", "ls -la src", "wc -l src/app.js", "git log -- '*.ts' \"src/{a,b}\"", "  git log -5  "];

const DENIED = ["factory approve 001", "factory status", "git log; factory approve 001", "git log && factory approve",
  "git log | sh", "git log > out.txt", "git log >> out", "git log < x", "git log & factory approve", "git log\nfactory approve",
  "echo $(factory approve)", "git log $(factory approve)", "git log `factory approve`", "git log \"$(factory approve)\"",
  "git log \"`x`\"", "(git log)", "git -c core.pager=x log", "git -C /x log", "git --git-dir=/x log", "git commit -m x",
  "git push", "git checkout main", "git log --output=/tmp/x", "git diff --output /tmp/x", "git diff --ext-diff", "git log --outp=/tmp/x", "git diff --ext",
  "FOO=1 git log", "env git log", "sh -c 'git log'", "bash", "rm -rf src", "cat x", "", "   ", "git", "git log \\; x",
  "git log 'unclosed", "git log \"unclosed", "ls $HOME", "ls ${HOME}", "ls !x",
  // Code review round 1: bash expands braces and globs after the hook looked at the words.
  "git log -1 {--output=/tmp/x,--format=format:a}", "git diff {--ext-diff,HEAD}", "git log *", "git log -- src/*.ts",
  "ls src/?", "wc -l src/[ab].js", "git log {a,b}", "git log --outpu{t,}=x", "git log --outpu[t]=x", "ls *",
  "git log -1 '--format=[core]%n%x09fsmonitor = touch PWNED%n' {--output=.git/config,-1}"];

test("a plain read-only command passes: no output", () => {
  for (const command of ALLOWED) assert.equal(bash(command), "", command);
});

test("everything else is denied with a reason that lists what may run", () => {
  for (const command of DENIED) {
    const out = bash(command);
    assert.ok(out, `not denied: ${JSON.stringify(command)}`);
    const d = JSON.parse(out).hookSpecificOutput;
    assert.equal(d.permissionDecision, "deny", command);
    assert.match(d.permissionDecisionReason, /git log, show, ls-files, ls-tree, blame, diff or shortlog, ls or wc/);
  }
});

test("a Bash event without a command string is denied", () => {
  assert.ok(bash(42));
  assert.ok(runHook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: {} }));
});

test("other tools and unreadable input pass", () => {
  assert.equal(bash("factory approve", "Read"), "");
  assert.equal(runHook("not json"), "");
  assert.equal(runHook(""), "");
});

// AC44: the capability planner's Write/Edit reaches only a capability document in the main checkout.
/** @param {string} tool @param {Record<string, unknown>} input @param {string} cwd */
const write = (tool, input, cwd) => runHook({ hook_event_name: "PreToolUse", session_id: "s1", agent_id: "a1",
  agent_type: "factory-capability-planner", cwd, tool_name: tool, tool_input: input });
/** @param {string} out @param {string} what */
function assertDenied(out, what) {
  assert.ok(out, `not denied: ${what}`);
  const d = JSON.parse(out).hookSpecificOutput;
  assert.equal(d.permissionDecision, "deny", what);
  assert.match(d.permissionDecisionReason, /factory\/capabilities\/cap-<name>\.md/, what);
}
async function capRepo() {
  const repo = await makeRepo("cap repo", { "README.md": "hi\n", "src/x.js": "x\n", "factory/capabilities/cap-old.md": "# Old\n" });
  writeFiles(repo, { "factory/capabilities/cap-draft.md": "# Draft\n" });
  return repo;
}

test("the planner may write only a capability document, committed or new", async () => {
  const repo = await capRepo();
  const caps = join(repo, "factory/capabilities");
  for (const [tool, input] of /** @type {[string, Record<string, unknown>][]} */ ([
    ["Write", { file_path: join(caps, "cap-new.md"), content: "# New\n" }],
    ["Write", { file_path: "factory/capabilities/cap-new.md", content: "# New\n" }],
    ["Edit", { file_path: join(caps, "cap-draft.md"), old_string: "Draft", new_string: "Plan" }],
    ["Edit", { file_path: join(caps, "cap-old.md"), old_string: "Old", new_string: "Reworked" }],
    ["Write", { file_path: "factory/capabilities/cap-old.md", content: "# Reworked\n" }],
    ["write", { file_path: join(caps, "cap-new.md"), content: "# New\n" }],
  ])) assert.equal(write(tool, input, repo), "", `${tool} ${input.file_path}`);
  symlinkSync(join(repo, "src/x.js"), join(caps, "cap-l.md"));
  writeFiles(repo, { "factory/capabilities/sub/cap-a.md": "x\n" });
  linkSync(join(caps, "cap-draft.md"), join(caps, "cap-hard.md"));
  const denied = [join(repo, ".git/config"), join(repo, "src/x.js"), join(caps, "cap-l.md"), join(caps, "cap-hard.md"), join(caps, "sub/cap-a.md"), join(caps, "notes.md"),
    join(caps, "cap-new.txt"), join(caps, "Cap-new.md"), "factory/capabilities/../capabilities/cap-new.md",
    `${caps}/../capabilities/cap-new.md`, join(tmpdir(), "cap-new.md"), ".git/config", "src/x.js", "", "factory/capabilities/"];
  for (const tool of ["Write", "Edit", "MultiEdit"])
    for (const file_path of denied) assertDenied(write(tool, { file_path, content: "x" }, repo), `${tool} ${file_path}`);
  assertDenied(write("Write", { content: "x" }, repo), "no file_path");
  assertDenied(write("Write", { file_path: 42 }, repo), "a file_path that is no string");
  assertDenied(write("NotebookEdit", { notebook_path: join(caps, "cap-n.ipynb"), new_source: "x" }, repo), "NotebookEdit");
  assertDenied(write("Write", { file_path: join(caps, "cap-new.md") }, join(repo, "src")), "cwd is no repo root");
});

test("the planner's Write hook reads the path field of the tool, and its deny names the path to use", async () => {
  const repo = await capRepo();
  const caps = join(repo, "factory/capabilities");
  assertDenied(write("NotebookEdit", { file_path: join(caps, "cap-new.md"), notebook_path: join(repo, "src/x.ipynb"), new_source: "x" }, repo),
    "NotebookEdit judged by file_path");
  assertDenied(write("Write", { notebook_path: join(caps, "cap-new.md"), content: "x" }, repo), "Write judged by notebook_path");
  const out = write("Write", { file_path: join(repo, "src/x.js"), content: "x" }, repo);
  assert.match(JSON.parse(out).hookSpecificOutput.permissionDecisionReason, /Use REPO\/factory\/capabilities\/cap-<name>\.md \(an absolute path/);
});

test("the planner's Write is denied outside a git checkout and in a linked worktree", async () => {
  const repo = await capRepo();
  const plain = mkdtempSync(join(tmpdir(), "fx-plain-"));
  writeFiles(plain, { "factory/capabilities/.keep": "" });
  assertDenied(write("Write", { file_path: join(plain, "factory/capabilities/cap-new.md") }, plain), "no git");
  const wt = join(mkdtempSync(join(tmpdir(), "fx-wt-")), "wt");
  git(repo, "worktree", "add", "-q", "-b", "side", wt);
  assertDenied(write("Write", { file_path: join(wt, "factory/capabilities/cap-new.md") }, wt), "linked worktree");
  assertDenied(runHook({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(repo, "factory/capabilities/cap-new.md") } }), "no cwd");
});

test("a linked factory or capabilities folder denies the planner's Write", async () => {
  const repo = await capRepo();
  const elsewhere = mkdtempSync(join(tmpdir(), "fx-else-"));
  renameSync(join(repo, "factory/capabilities"), join(elsewhere, "capabilities"));
  symlinkSync(join(elsewhere, "capabilities"), join(repo, "factory/capabilities"));
  assertDenied(write("Write", { file_path: join(repo, "factory/capabilities/cap-new.md") }, repo), "linked capabilities");
  const other = await capRepo();
  const outside = mkdtempSync(join(tmpdir(), "fx-else-"));
  renameSync(join(other, "factory"), join(outside, "factory"));
  symlinkSync(join(outside, "factory"), join(other, "factory"));
  assertDenied(write("Write", { file_path: join(other, "factory/capabilities/cap-new.md") }, other), "linked factory");
});

test("the planner's frontmatter runs the read-only hook on Write and Edit too", () => {
  const text = readFileSync(new URL("../templates/claude/agents/factory-capability-planner.md", import.meta.url), "utf8");
  assert.match(text, /^ {4}- matcher: Write\|Edit\|MultiEdit\|NotebookEdit\n {6}hooks:\n {8}- type: command\n {10}command: node "\$CLAUDE_PROJECT_DIR\/\.claude\/hooks\/factory-read-only\.mjs"$/m);
});

// ---------- under codex: one hooks.json entry for every agent, the script picks recon and the planner ----------

/** @param {string} agentType @param {string} tool @param {object} toolInput @param {string} [cwd] */
const codexEvent = (agentType, tool, toolInput, cwd = "/x") => runHook({ hook_event_name: "PreToolUse", session_id: "s", turn_id: "t",
  cwd, ...(agentType ? { agent_id: "019a", agent_type: agentType } : {}), tool_name: tool, tool_input: toolInput }, ["codex"]);
const denied = (/** @type {string} */ out) => out.includes('"permissionDecision":"deny"');

test("codex: recon and the planner get the same Bash rule; other agents and the main session pass", () => {
  for (const agent of ["factory-recon", "factory-capability-planner"]) {
    assert.ok(denied(codexEvent(agent, "Bash", { command: "factory approve 001" })), agent);
    assert.equal(codexEvent(agent, "Bash", { command: "git log --oneline -5" }), "", agent);
  }
  assert.equal(codexEvent("factory-designer", "Bash", { command: "factory approve 001" }), "");
  assert.equal(codexEvent("", "Bash", { command: "factory approve 001" }), "");
  assert.equal(codexEvent("factory-code-reviewer", "apply_patch", { command: "*** Begin Patch\n*** Add File: src/a.js\n+x\n*** End Patch" }), "");
});

test("codex: recon may patch nothing; the planner only capability documents in the main checkout", async () => {
  const repo = await makeRepo("cap codex", { "README.md": "hi\n", "factory/capabilities/cap-old.md": "# Old\n" });
  const patch = (/** @type {string[]} */ ...body) => ({ command: ["*** Begin Patch", ...body, "*** End Patch"].join("\n") });
  assert.ok(denied(codexEvent("factory-recon", "apply_patch", patch("*** Add File: factory/capabilities/cap-new.md", "+# New"), repo)));
  assert.equal(codexEvent("factory-capability-planner", "apply_patch", patch("*** Add File: factory/capabilities/cap-new.md", "+# New"), repo), "");
  assert.equal(codexEvent("factory-capability-planner", "apply_patch",
    patch(`*** Update File: ${join(repo, "factory/capabilities/cap-old.md")}`, "@@", "-# Old", "+# Plan"), repo), "");
  for (const body of [["*** Add File: src/a.js", "+x"], ["*** Add File: factory/capabilities/cap-new.md", "+x", "*** Update File: README.md", "@@", "-hi", "+ho"],
    ["*** Update File: factory/capabilities/cap-old.md", "*** Move to: src/x.md"], ["*** Delete File: factory/capabilities/cap-old.md"],
    ["  *** Update File: .git/config", "@@", "-a", "+b"], ["no header at all"],
    // Codex trims every Unicode space (Rust trim), U+0085 too; an unknown *** line is denied.
    ["*** Add File: factory/capabilities/cap-a.md", "+x", "\u0085*** Delete File: README.md"],
    ["*** Add File: factory/capabilities/cap-a.md", "+x", "\u3000*** Update File: README.md", "@@", "-hi", "+ho"],
    ["*** Add File: factory/capabilities/cap-a.md", "+x", "*** Copy File: README.md"],
    ["*** Add File:  factory/capabilities/cap-a.md", "+x"]])
    assert.ok(denied(codexEvent("factory-capability-planner", "apply_patch", patch(...body), repo)), body.join(" | "));
});

test("codex: the patch may come as tool_input.input", async () => {
  const repo = await makeRepo("cap input", { "README.md": "hi\n" });
  const input = ["*** Begin Patch", "*** Add File: factory/capabilities/cap-new.md", "+# New", "*** End Patch"].join("\n");
  assert.equal(codexEvent("factory-capability-planner", "apply_patch", { input }, repo), "");
  assert.ok(denied(codexEvent("factory-capability-planner", "apply_patch", { input: input.replace("factory/capabilities/cap-new.md", "src/x.js") }, repo)));
});

test("codex: without the codex argument the script keeps its Claude behaviour", () => {
  assert.ok(denied(runHook({ hook_event_name: "PreToolUse", agent_type: "factory-designer", tool_name: "Bash", tool_input: { command: "factory status" } })));
});
