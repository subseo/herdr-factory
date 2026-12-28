import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { makeRepo, writeFiles } from "./helpers/git-repo.js";

const SCRIPT = fileURLToPath(new URL("../templates/claude/hooks/factory-log.mjs", import.meta.url));

/** @param {string|undefined} projectDir @param {object|string} payload @param {Record<string, string>} [env] @param {string[]} [args] */
function runHook(projectDir, payload, env = {}, args = []) {
  const input = typeof payload === "string" ? payload : JSON.stringify(payload);
  /** @type {Record<string, string>} */
  const full = { PATH: process.env.PATH ?? "", ...env };
  if (projectDir !== undefined) full.CLAUDE_PROJECT_DIR = projectDir;
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { input, env: full, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "");
}

/** A main repo with the switch on and job folders, and fake worktree folders pointing at it. */
/** @param {string[]} [jobs] @param {boolean} [on] */
async function setup(jobs = ["001-a"], on = true) {
  const repo = await makeRepo();
  for (const j of jobs) mkdirSync(join(repo, "factory/jobs", j), { recursive: true });
  if (on) writeFiles(repo, { "factory/log.on": "{\"since\":\"x\"}" });
  const wtBase = mkdtempSync(join(tmpdir(), "fx-wt-"));
  const worktree = (/** @type {string} */ name) => {
    const dir = join(wtBase, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".git"), `gitdir: ${repo}/.git/worktrees/${name}\n`);
    return dir;
  };
  return { repo, worktree };
}

/** @param {string} path @returns {any[]} */
const lines = (path) => readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));

const post = { hook_event_name: "PostToolUse", session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" },
  tool_response: { stdout: "a" }, duration_ms: 12 };

test("off: no switch file, nothing written", async () => {
  const { repo, worktree } = await setup(["001-a"], false);
  runHook(worktree("factory-001-a"), { ...post, agent_type: "factory-lead" });
  assert.ok(!existsSync(join(repo, "factory/jobs/001-a/log")));
});

test("job worktree, lead by agent_type", async () => {
  const { repo, worktree } = await setup();
  runHook(worktree("factory-001-a"), { ...post, agent_type: "factory-lead" }, { HC_TERMINAL_ID: "t1" });
  const [l, ...rest] = lines(join(repo, "factory/jobs/001-a/log/lead-s1.jsonl"));
  assert.equal(rest.length, 0);
  assert.equal(l.job, "001-a");
  assert.equal(l.task, null);
  assert.equal(l.agent, "lead");
  assert.equal(l.terminal, "t1");
  assert.equal(l.duration_ms, 12);
  assert.equal(l.tool_response.stdout, "a");
  assert.ok(!Number.isNaN(Date.parse(l.ts)));
});

test("task worktree, developer", async () => {
  const { repo, worktree } = await setup();
  runHook(worktree("factory-001-a-t1-ui"), { ...post, agent_type: "factory-developer" });
  const [l] = lines(join(repo, "factory/jobs/001-a/log/developer-t1-ui-s1.jsonl"));
  assert.equal(l.task, "t1-ui");
  assert.equal(l.agent, "developer-t1-ui");
});

test("S job developer in the job worktree", async () => {
  const { repo, worktree } = await setup();
  writeFiles(repo, { "factory/jobs/001-a/status/lead.json": JSON.stringify({ tasks: { t1: "working" } }) });
  runHook(worktree("factory-001-a"), { ...post, agent_type: "factory-developer" });
  const [l] = lines(join(repo, "factory/jobs/001-a/log/developer-t1-s1.jsonl"));
  assert.equal(l.task, "t1");
});

test("subagent gets its own file", async () => {
  const { repo, worktree } = await setup();
  runHook(worktree("factory-001-a"), { ...post, agent_id: "ag9", agent_type: "factory-code-reviewer" });
  const [l] = lines(join(repo, "factory/jobs/001-a/log/factory-code-reviewer-ag9.jsonl"));
  assert.equal(l.agent, "factory-code-reviewer");
});

test("a Claude event with an agent_id and an empty agent_type is not logged", async () => {
  const { repo, worktree } = await setup();
  runHook(worktree("factory-001-a"), { ...post, agent_id: "ag7", agent_type: "" });
  runHook(worktree("factory-001-a"), { ...post, hook_event_name: "SubagentStop", agent_id: "ag7", agent_type: "" });
  assert.ok(!existsSync(join(repo, "factory/jobs/001-a/log")), "no file, not even the folder");
});

test("a pi bg child without agent_type is still logged", async () => {
  const { repo, worktree } = await setup();
  runHook(worktree("factory-001-a"), { ...post, agent_id: "bg-1", agent_type: "" });
  assert.ok(existsSync(join(repo, "factory/jobs/001-a/log/subagent-bg-1.jsonl")));
});

test("an S job's developer is named from its terminal before lead.json", async () => {
  const { repo, worktree } = await setup();
  writeFiles(repo, { "factory/jobs/001-a/status/lead.json": JSON.stringify({ state: "working" }) });
  const hc = hcName("dev-001-t1-core");
  runHook(worktree("factory-001-a"), { ...post, agent_type: "factory-developer" }, { PATH: hc.PATH, HC_TERMINAL_ID: "t9" });
  const [l] = lines(join(repo, "factory/jobs/001-a/log/developer-t1-core-s1.jsonl"));
  assert.deepEqual([l.task, l.agent], ["t1-core", "developer-t1-core"]);
});

test("a session with an empty agent_type uses the folder's agent", async () => {
  const { repo, worktree } = await setup();
  runHook(worktree("factory-001-a"), { ...post, agent_type: "" });
  assert.ok(existsSync(join(repo, "factory/jobs/001-a/log/lead-s1.jsonl")));
  runHook(worktree("factory-001-a-t1-x"), { ...post, agent_type: "" });
  assert.ok(existsSync(join(repo, "factory/jobs/001-a/log/developer-t1-x-s1.jsonl")));
});

test("longest job", async () => {
  const { repo, worktree } = await setup(["003-x", "003-x-y"]);
  runHook(worktree("factory-003-x-y-t1"), { ...post, agent_type: "factory-developer" });
  const [l] = lines(join(repo, "factory/jobs/003-x-y/log/developer-t1-s1.jsonl"));
  assert.deepEqual([l.job, l.task], ["003-x-y", "t1"]);
});

test("manager only", async () => {
  const { repo } = await setup();
  writeFiles(repo, { "factory/board.json": JSON.stringify({ managerAddress: "m1" }) });
  runHook(repo, post, { HC_TERMINAL_ID: "other" });
  runHook(repo, post);
  assert.ok(!existsSync(join(repo, "factory/log/manager")));
  runHook(repo, post, { HC_TERMINAL_ID: "m1" });
  const [l] = lines(join(repo, "factory/log/manager/manager-s1.jsonl"));
  assert.deepEqual([l.job, l.task, l.agent], [null, null, "manager"]);
});

test("a worktree of no job is not logged", async () => {
  const { repo, worktree } = await setup();
  runHook(worktree("factory-999-nope"), post);
  runHook(worktree("my-own-branch"), post);
  assert.ok(!existsSync(join(repo, "factory/log")));
  const bare = await makeRepo();
  writeFiles(bare, { "factory/log.on": "{}" });
  const wt = join(mkdtempSync(join(tmpdir(), "fx-wt-")), "factory-001-a");
  mkdirSync(wt);
  writeFileSync(join(wt, ".git"), `gitdir: ${bare}/.git/worktrees/x\n`);
  runHook(wt, post);
  assert.ok(!existsSync(join(bare, "factory/log")) && !existsSync(join(bare, "factory/jobs")), "no factory/jobs: nothing");
});

test("logs are readable only by the owner", async () => {
  const { repo, worktree } = await setup();
  runHook(worktree("factory-001-a"), { ...post, agent_type: "factory-lead" });
  const dir = join(repo, "factory/jobs/001-a/log");
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, "lead-s1.jsonl")).mode & 0o777, 0o600);
});

test("a relative gitdir is resolved from the worktree", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  writeFileSync(join(wt, ".git"), `gitdir: ${relative(wt, repo)}/.git/worktrees/factory-001-a\n`);
  runHook(wt, { ...post, agent_type: "factory-lead" });
  assert.ok(existsSync(join(repo, "factory/jobs/001-a/log/lead-s1.jsonl")));
});

test("transcripts are copied", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const src = join(mkdtempSync(join(tmpdir(), "fx-tr-")), "t.jsonl");
  writeFileSync(src, "{\"a\":1}\n");
  const log = join(repo, "factory/jobs/001-a/log");
  runHook(wt, { hook_event_name: "Stop", session_id: "s1", agent_type: "factory-lead", transcript_path: src });
  assert.equal(readFileSync(join(log, "lead-s1.transcript.jsonl"), "utf8"), "{\"a\":1}\n");
  runHook(wt, { hook_event_name: "SubagentStop", session_id: "s1", agent_id: "ag9", agent_type: "factory-code-reviewer",
    agent_transcript_path: src });
  assert.equal(readFileSync(join(log, "factory-code-reviewer-ag9.transcript.jsonl"), "utf8"), "{\"a\":1}\n");
  runHook(wt, { hook_event_name: "Stop", session_id: "s2", agent_type: "factory-lead", transcript_path: join(src, "missing") });
  assert.equal(lines(join(log, "lead-s2.jsonl")).length, 1);
  assert.ok(!existsSync(join(log, "lead-s2.transcript.jsonl")));
});

test("bad input", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  runHook(wt, "not json");
  runHook(wt, "");
  const plain = mkdtempSync(join(tmpdir(), "fx-plain-"));
  runHook(plain, post);
  runHook(undefined, post);
  assert.ok(!existsSync(join(repo, "factory/jobs/001-a/log")));
});

test("no {{ in the script", () => {
  assert.ok(!readFileSync(SCRIPT, "utf8").includes("{{"));
});

// pi: a subagent's tool events carry neither agent_id nor agent_type, only session_id pi-code-bg-<id>;
// its SubagentStart carries agent_id bg-<id> and agent_type.
const piStart = { hook_event_name: "SubagentStart", session_id: "pi-lead", agent_id: "bg-7", agent_type: "factory-code-reviewer" };
const piPost = { ...post, session_id: "pi-code-bg-7" };

test("AC1 a pi subagent's events are logged as that subagent", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const log = join(repo, "factory/jobs/001-a/log");
  runHook(wt, piStart);
  assert.equal(lines(join(log, "factory-code-reviewer-bg-7.jsonl"))[0].agent, "factory-code-reviewer");
  assert.ok(existsSync(join(log, ".subagents.json")), "the mapping is recorded");
  runHook(wt, piPost);
  const [l, ...rest] = lines(join(log, "factory-code-reviewer-pi-code-bg-7.jsonl"));
  assert.equal(rest.length, 0);
  assert.deepEqual([l.job, l.task, l.agent], ["001-a", null, "factory-code-reviewer"]);
  assert.ok(!existsSync(join(log, "lead-pi-code-bg-7.jsonl")));
});

test("AC1 several pi subagents keep their own types, in a task worktree too", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a-t1-x");
  const log = join(repo, "factory/jobs/001-a/log");
  runHook(wt, piStart);
  runHook(wt, { ...piStart, agent_id: "bg-8", agent_type: "factory-security-reviewer" });
  runHook(wt, { ...piPost, session_id: "pi-code-bg-8" });
  runHook(wt, piPost);
  assert.equal(lines(join(log, "factory-security-reviewer-pi-code-bg-8.jsonl"))[0].agent, "factory-security-reviewer");
  const [l] = lines(join(log, "factory-code-reviewer-pi-code-bg-7.jsonl"));
  assert.deepEqual([l.task, l.agent], ["t1-x", "factory-code-reviewer"]);
});

test("AC2 a pi subagent without a recorded start, or with a corrupt mapping, uses the folder's agent", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const log = join(repo, "factory/jobs/001-a/log");
  runHook(wt, piPost);
  assert.equal(lines(join(log, "lead-pi-code-bg-7.jsonl"))[0].agent, "lead");
  writeFileSync(join(log, ".subagents.json"), "{not json\n\u0000[1,2]\nnull\n\"x\"\n");
  runHook(wt, { ...piPost, session_id: "pi-code-bg-9" });
  assert.equal(lines(join(log, "lead-pi-code-bg-9.jsonl"))[0].agent, "lead");
  // A start recorded after the garbage still counts.
  runHook(wt, piStart);
  runHook(wt, piPost);
  assert.equal(lines(join(log, "factory-code-reviewer-pi-code-bg-7.jsonl"))[0].agent, "factory-code-reviewer");
});

test("AC2 an unreadable mapping file still logs the event", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const log = join(repo, "factory/jobs/001-a/log");
  mkdirSync(join(log, ".subagents.json"), { recursive: true });
  runHook(wt, piStart);
  runHook(wt, piPost);
  assert.equal(lines(join(log, "factory-code-reviewer-bg-7.jsonl"))[0].agent, "factory-code-reviewer");
  assert.equal(lines(join(log, "lead-pi-code-bg-7.jsonl"))[0].agent, "lead");
});

test("AC3 Claude events never touch or match the mapping", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const log = join(repo, "factory/jobs/001-a/log");
  runHook(wt, { hook_event_name: "SubagentStart", session_id: "s1", agent_id: "ag9", agent_type: "factory-code-reviewer" });
  assert.ok(!existsSync(join(log, ".subagents.json")), "a Claude subagent records nothing");
  runHook(wt, piStart);
  for (const session_id of ["bg-7", "s1", "x-pi-code-bg-7", "pi-code-bg-7x"]) runHook(wt, { ...post, session_id });
  for (const s of ["bg-7", "s1", "x-pi-code-bg-7", "pi-code-bg-7x"]) assert.ok(existsSync(join(log, `lead-${s}.jsonl`)), s);
  runHook(wt, { ...piPost, agent_type: "factory-lead" });
  assert.ok(existsSync(join(log, "lead-pi-code-bg-7.jsonl")), "an agent_type wins over the mapping");
  runHook(wt, { ...piPost, agent_id: "ag9", agent_type: "factory-ux-reviewer" });
  assert.ok(existsSync(join(log, "factory-ux-reviewer-ag9.jsonl")), "an agent_id wins over the mapping");
});

test("AC4 the mapping is owner-only and not a log for factory log", async () => {
  const { repo, worktree } = await setup();
  runHook(worktree("factory-001-a"), piStart);
  const log = join(repo, "factory/jobs/001-a/log");
  assert.equal(statSync(log).mode & 0o777, 0o700);
  assert.equal(statSync(join(log, ".subagents.json")).mode & 0o777, 0o600);
});

// Job 007: a pi child's transcript is kept under the subagent's name, and file names are safe.
/** @param {string} [text] @returns {string} a transcript file outside the repo */
function transcript(text = "{\"a\":1}\n") {
  const src = join(mkdtempSync(join(tmpdir(), "fx-tr-")), "t.jsonl");
  writeFileSync(src, text);
  return src;
}

test("AC1 a pi SubagentStop copies the child's transcript_path under the subagent's name", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const log = join(repo, "factory/jobs/001-a/log");
  const src = transcript("{\"child\":7}\n");
  runHook(wt, piStart);
  runHook(wt, { hook_event_name: "SubagentStop", session_id: "pi-lead", agent_id: "bg-7",
    agent_type: "factory-code-reviewer", transcript_path: src });
  assert.equal(readFileSync(join(log, "factory-code-reviewer-bg-7.transcript.jsonl"), "utf8"), "{\"child\":7}\n");
});

test("AC1 a pi child's own Stop and SessionEnd copy its transcript as T-bg-<id>", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a-t1-x");
  const log = join(repo, "factory/jobs/001-a/log");
  runHook(wt, piStart);
  runHook(wt, { hook_event_name: "Stop", session_id: "pi-code-bg-7", transcript_path: transcript("{\"stop\":1}\n") });
  const kept = join(log, "factory-code-reviewer-bg-7.transcript.jsonl");
  assert.equal(readFileSync(kept, "utf8"), "{\"stop\":1}\n");
  assert.ok(!existsSync(join(log, "factory-code-reviewer-pi-code-bg-7.transcript.jsonl")));
  runHook(wt, { hook_event_name: "SessionEnd", session_id: "pi-code-bg-7", transcript_path: transcript("{\"end\":1}\n") });
  assert.equal(readFileSync(kept, "utf8"), "{\"end\":1}\n");
  // SubagentStop without a path keeps the copy.
  runHook(wt, { hook_event_name: "SubagentStop", session_id: "pi-lead", agent_id: "bg-7", agent_type: "factory-code-reviewer" });
  assert.equal(readFileSync(kept, "utf8"), "{\"end\":1}\n");
});

test("AC2 Claude: agent_transcript_path wins, the lead's transcript is never a subagent's", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const log = join(repo, "factory/jobs/001-a/log");
  const lead = transcript("{\"lead\":1}\n");
  const sub = transcript("{\"sub\":1}\n");
  runHook(wt, { hook_event_name: "SubagentStop", session_id: "s1", agent_id: "ag9", agent_type: "factory-code-reviewer",
    transcript_path: lead });
  assert.ok(!existsSync(join(log, "factory-code-reviewer-ag9.transcript.jsonl")), "no bg- id: the lead's path is not copied");
  runHook(wt, { hook_event_name: "SubagentStop", session_id: "s1", agent_id: "ag9", agent_type: "factory-code-reviewer",
    transcript_path: lead, agent_transcript_path: sub });
  assert.equal(readFileSync(join(log, "factory-code-reviewer-ag9.transcript.jsonl"), "utf8"), "{\"sub\":1}\n");
  runHook(wt, { hook_event_name: "SubagentStop", session_id: "pi-lead", agent_id: "bg-8", agent_type: "factory-code-reviewer",
    transcript_path: lead, agent_transcript_path: sub });
  assert.equal(readFileSync(join(log, "factory-code-reviewer-bg-8.transcript.jsonl"), "utf8"), "{\"sub\":1}\n",
    "agent_transcript_path wins under pi too");
  runHook(wt, { hook_event_name: "Stop", session_id: "s1", agent_type: "factory-lead", transcript_path: lead });
  assert.equal(readFileSync(join(log, "lead-s1.transcript.jsonl"), "utf8"), "{\"lead\":1}\n");
});

test("AC2 a missing pi transcript copies nothing and stays silent", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const log = join(repo, "factory/jobs/001-a/log");
  const gone = join(transcript(), "missing");
  runHook(wt, piStart);
  runHook(wt, { hook_event_name: "SubagentStop", session_id: "pi-lead", agent_id: "bg-7", agent_type: "factory-code-reviewer",
    transcript_path: gone });
  runHook(wt, { hook_event_name: "Stop", session_id: "pi-code-bg-7", transcript_path: gone });
  runHook(wt, { hook_event_name: "Stop", session_id: "pi-code-bg-7", transcript_path: log });
  assert.ok(!existsSync(join(log, "factory-code-reviewer-bg-7.transcript.jsonl")));
  assert.equal(lines(join(log, "factory-code-reviewer-pi-code-bg-7.jsonl")).length, 2);
});

test("AC3 unsafe agent and id parts stay inside the log dir, the line keeps the original", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const log = join(repo, "factory/jobs/001-a/log");
  const src = transcript();
  // Claude subagent with an unsafe type and id.
  runHook(wt, { hook_event_name: "SubagentStop", session_id: "s1", agent_id: "../../ag", agent_type: "../x",
    agent_transcript_path: src });
  assert.equal(lines(join(log, ".._x-.._.._ag.jsonl"))[0].agent_type, "../x");
  assert.ok(existsSync(join(log, ".._x-.._.._ag.transcript.jsonl")));
  // A session with an unsafe type and session id.
  runHook(wt, { ...post, session_id: "a/b c", agent_type: "../x" });
  const [l] = lines(join(log, ".._x-a_b_c.jsonl"));
  assert.deepEqual([l.agent, l.session_id], ["../x", "a/b c"]);
  // The same type as a pi mapping.
  runHook(wt, { ...piStart, agent_type: "../x" });
  runHook(wt, piPost);
  assert.equal(lines(join(log, ".._x-pi-code-bg-7.jsonl"))[0].agent, "../x");
  runHook(wt, { hook_event_name: "Stop", session_id: "pi-code-bg-7", transcript_path: src });
  assert.ok(existsSync(join(log, ".._x-bg-7.transcript.jsonl")));
  assert.ok(!existsSync(join(repo, "factory/jobs/001-a/x-bg-7.transcript.jsonl")));
  assert.ok(!existsSync(join(repo, "factory/jobs/001-a/x-pi-code-bg-7.jsonl")));
  assert.ok(!existsSync(join(repo, "factory/jobs/001-a/x-s1.jsonl")));
});

test("AC3 normal names are unchanged", async () => {
  const { repo, worktree } = await setup();
  const log = join(repo, "factory/jobs/001-a/log");
  runHook(worktree("factory-001-a-t1-x"), { ...post, agent_type: "" });
  assert.ok(existsSync(join(log, "developer-t1-x-s1.jsonl")));
  runHook(worktree("factory-001-a"), piStart);
  runHook(worktree("factory-001-a"), piPost);
  assert.ok(existsSync(join(log, "factory-code-reviewer-bg-7.jsonl")));
  assert.ok(existsSync(join(log, "factory-code-reviewer-pi-code-bg-7.jsonl")));
});

// Job 008: under pi a main session has no agent_type; in the job worktree the hook asks hc for the
// terminal's name (lead-<n> or dev-<n>-<task>) once and caches it in the log dir.
/**
 * A fake hc in its own PATH dir (no real hc, no other programs): records its argv, prints `out`.
 * @param {{ out?: string, code?: number, hang?: boolean }} [opts]
 */
function fakeHc({ out = "", code = 0, hang = false } = {}) {
  const bin = mkdtempSync(join(tmpdir(), "fx-bin-"));
  const calls = join(bin, "calls");
  const body = [`require("fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
    hang ? "setInterval(() => {}, 1000);" : `process.stdout.write(${JSON.stringify(out)}); process.exit(${code});`];
  writeFileSync(join(bin, "hc"), `#!${process.execPath}\n${body.join("\n")}\n`, { mode: 0o755 });
  return {
    PATH: bin,
    /** @returns {string[][]} */
    calls: () => (existsSync(calls) ? lines(calls) : []),
  };
}
/** @param {string} name */
const hcName = (name) => fakeHc({ out: JSON.stringify({ address: "t9", name, state: "live" }) });

test("AC1 pi S job developer in the job worktree is named by its terminal", async () => {
  const { repo, worktree } = await setup();
  const hc = hcName("dev-001-t1-x");
  runHook(worktree("factory-001-a"), post, { PATH: hc.PATH, HC_TERMINAL_ID: "t9" });
  const [l] = lines(join(repo, "factory/jobs/001-a/log/developer-t1-x-s1.jsonl"));
  assert.deepEqual([l.job, l.task, l.agent, l.terminal], ["001-a", "t1-x", "developer-t1-x", "t9"]);
  assert.deepEqual(hc.calls(), [["get", "t9", "--json"]]);
  assert.ok(!existsSync(join(repo, "factory/jobs/001-a/log/lead-s1.jsonl")));
});

test("AC1 pi lead's terminal gives agent lead, task null", async () => {
  const { repo, worktree } = await setup();
  const hc = hcName("lead-001");
  runHook(worktree("factory-001-a"), post, { PATH: hc.PATH, HC_TERMINAL_ID: "t9" });
  const [l] = lines(join(repo, "factory/jobs/001-a/log/lead-s1.jsonl"));
  assert.deepEqual([l.task, l.agent], [null, "lead"]);
  assert.equal(hc.calls().length, 1);
});

test("a coded terminal name (lead-hm001, dev-hm001-t1-x) routes like the old one", async () => {
  const { repo, worktree } = await setup();
  const log = join(repo, "factory/jobs/001-a/log");
  runHook(worktree("factory-001-a"), post, { PATH: hcName("lead-hm001").PATH, HC_TERMINAL_ID: "t9" });
  const [l] = lines(join(log, "lead-s1.jsonl"));
  assert.deepEqual([l.task, l.agent], [null, "lead"]);
  runHook(worktree("factory-001-a"), { ...post, session_id: "s2" }, { PATH: hcName("dev-hm001-t1-x").PATH, HC_TERMINAL_ID: "t8" });
  const [d] = lines(join(log, "developer-t1-x-s2.jsonl"));
  assert.deepEqual([d.task, d.agent], ["t1-x", "developer-t1-x"]);
  // A code of digits is still a code, and the old name stays valid.
  runHook(worktree("factory-001-a"), { ...post, session_id: "s3" }, { PATH: hcName("lead-12001").PATH, HC_TERMINAL_ID: "t7" });
  assert.equal(lines(join(log, "lead-s3.jsonl"))[0].agent, "lead");
});

test("a codex reviewer's terminal routes to its role, the architecture review to the architect", async () => {
  const { repo, worktree } = await setup();
  const log = join(repo, "factory/jobs/001-a/log");
  const cwd = worktree("factory-001-a");
  for (const [key, agent] of [["code", "factory-code-reviewer"], ["architecture", "factory-architect"], ["approver", "factory-approver"], ["spec", "factory-spec-reviewer"]]) {
    runHook(undefined, { ...post, session_id: key, cwd }, { PATH: hcName(`rev-hm001-${key}`).PATH, HC_TERMINAL_ID: `t-${key}` }, ["codex"]);
    const [l] = lines(join(log, `${agent}-${key}.jsonl`));
    assert.deepEqual([l.task, l.agent], [null, agent]);
  }
});

test("AC2 the terminal lookup runs once and is cached owner-only in the log dir", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const log = join(repo, "factory/jobs/001-a/log");
  const hc = hcName("dev-001-t1-x");
  for (let i = 0; i < 3; i++) runHook(wt, post, { PATH: hc.PATH, HC_TERMINAL_ID: "t9" });
  assert.equal(hc.calls().length, 1);
  assert.equal(lines(join(log, "developer-t1-x-s1.jsonl")).length, 3);
  const cache = join(log, ".terminal-t9.json");
  assert.equal(statSync(cache).mode & 0o777, 0o600);
  // Another terminal is looked up on its own.
  runHook(wt, { ...post, session_id: "s2" }, { PATH: hc.PATH, HC_TERMINAL_ID: "t8" });
  assert.equal(hc.calls().length, 2);
});

test("AC2 no usable name is cached too", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const hc = hcName("tests-001-t1-x");
  for (let i = 0; i < 3; i++) runHook(wt, post, { PATH: hc.PATH, HC_TERMINAL_ID: "t9" });
  assert.equal(hc.calls().length, 1);
  assert.equal(lines(join(repo, "factory/jobs/001-a/log/lead-s1.jsonl")).length, 3);
});

test("AC2 a new session in a reused terminal id is looked up again", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  runHook(wt, post, { PATH: hcName("dev-001-t1-x").PATH, HC_TERMINAL_ID: "t9" });
  const hc = hcName("lead-001");
  runHook(wt, { ...post, session_id: "s2" }, { PATH: hc.PATH, HC_TERMINAL_ID: "t9" });
  runHook(wt, { ...post, session_id: "s2" }, { PATH: hc.PATH, HC_TERMINAL_ID: "t9" });
  assert.equal(hc.calls().length, 1);
  assert.equal(lines(join(repo, "factory/jobs/001-a/log/lead-s2.jsonl")).length, 2);
});

test("AC3 every lookup failure falls back to the folder's agent, silently", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const log = join(repo, "factory/jobs/001-a/log");
  const empty = mkdtempSync(join(tmpdir(), "fx-bin-"));
  const cases = {
    missing: { PATH: empty },
    exit1: fakeHc({ out: JSON.stringify({ name: "dev-001-t1-x" }), code: 1 }),
    badJson: fakeHc({ out: "{not json" }),
    noName: fakeHc({ out: JSON.stringify({ address: "t9" }) }),
    nameNotString: fakeHc({ out: JSON.stringify({ name: 7 }) }),
    arrayJson: fakeHc({ out: "[\"dev-001-t1-x\"]" }),
    otherKind: hcName("tests-001-t1-x"),
    noTask: hcName("dev-001"),
    leadWithTask: hcName("lead-001-t1-x"),
    otherJobLead: hcName("lead-002"),
    otherJobDev: hcName("dev-002-t1-x"),
    longerNumber: hcName("lead-0011"),
    otherJobCodedLead: hcName("lead-hm002"),
    otherJobCodedDev: hcName("dev-hm002-t1-x"),
    codedTooLong: hcName("lead-hmx001"),
  };
  for (const [s, hc] of Object.entries(cases)) {
    runHook(wt, { ...post, session_id: s }, { PATH: hc.PATH, HC_TERMINAL_ID: `t-${s}` });
    const [l] = lines(join(log, `lead-${s}.jsonl`));
    assert.deepEqual([l.task, l.agent], [null, "lead"], s);
    if ("calls" in hc) assert.equal(hc.calls().length, 1, `${s}: hc was asked`);
  }
});

test("AC3 a hung hc is cut off by a short timeout", async () => {
  const { repo, worktree } = await setup();
  const hc = fakeHc({ hang: true });
  const start = Date.now();
  runHook(worktree("factory-001-a"), post, { PATH: hc.PATH, HC_TERMINAL_ID: "t9" });
  assert.ok(Date.now() - start < 5000, `took ${Date.now() - start} ms`);
  assert.equal(lines(join(repo, "factory/jobs/001-a/log/lead-s1.jsonl"))[0].agent, "lead");
  assert.equal(hc.calls().length, 1);
});

test("AC4 Claude, pi children, task worktrees, the manager and no terminal never call hc", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const log = join(repo, "factory/jobs/001-a/log");
  const hc = hcName("dev-001-t1-x");
  const env = { PATH: hc.PATH, HC_TERMINAL_ID: "t9" };
  runHook(wt, { ...post, agent_type: "factory-lead" }, env);
  runHook(wt, { ...post, session_id: "s2", agent_id: "ag9" }, env);
  runHook(wt, { ...post, session_id: "s3", agent_id: "ag9", agent_type: "factory-code-reviewer" }, env);
  runHook(wt, { ...post, session_id: "pi-code-bg-7" }, env);
  runHook(wt, piStart, env);
  runHook(wt, piPost, env);
  runHook(wt, { ...post, session_id: "s4" }, { PATH: hc.PATH });
  runHook(worktree("factory-001-a-t1-x"), { ...post, session_id: "s5" }, env);
  writeFiles(repo, { "factory/board.json": JSON.stringify({ managerAddress: "t9" }) });
  runHook(repo, { ...post, session_id: "s6" }, env);
  assert.deepEqual(hc.calls(), []);
  for (const f of ["lead-s1", "subagent-ag9", "factory-code-reviewer-ag9", "lead-pi-code-bg-7",
    "factory-code-reviewer-pi-code-bg-7", "lead-s4", "developer-t1-x-s5"]) assert.ok(existsSync(join(log, `${f}.jsonl`)), f);
  assert.ok(existsSync(join(repo, "factory/log/manager/manager-s6.jsonl")));
  assert.ok(!existsSync(join(log, ".terminal-t9.json")));
});

test("AC5 a task id from the terminal name must look like t<n>-words", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const log = join(repo, "factory/jobs/001-a/log");
  for (const [i, name] of ["dev-001-T1-x", "dev-001-t1_x", "dev-001-x1", "dev-001-t1-", "dev-001-t-x", "dev-001-t1--x"].entries()) {
    runHook(wt, { ...post, session_id: `s${i}` }, { PATH: hcName(name).PATH, HC_TERMINAL_ID: `t${i}` });
    assert.equal(lines(join(log, `lead-s${i}.jsonl`))[0].agent, "lead", name);
  }
  runHook(wt, { ...post, session_id: "ok" }, { PATH: hcName("dev-001-t12-a1-b").PATH, HC_TERMINAL_ID: "t-ok" });
  assert.equal(lines(join(log, "developer-t12-a1-b-ok.jsonl"))[0].task, "t12-a1-b");
});

test("AC5 the cache file name uses the sanitised terminal id", async () => {
  const { repo, worktree } = await setup();
  const hc = hcName("lead-001");
  runHook(worktree("factory-001-a"), post, { PATH: hc.PATH, HC_TERMINAL_ID: "../a b" });
  assert.ok(existsSync(join(repo, "factory/jobs/001-a/log/.terminal-.._a_b.json")));
  assert.ok(!existsSync(join(repo, "factory/jobs/001-a/.terminal-.._a b.json")));
  assert.ok(!existsSync(join(repo, "factory/jobs/001-a/a b.json")));
  assert.deepEqual(hc.calls(), [["get", "../a b", "--json"]]);
});

// Job 009: copied transcripts are owner-only, and the terminal cache leaves no temp file behind.
test("AC1 copied transcripts are 0600 whatever the source's and the log dir's mode", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const log = join(repo, "factory/jobs/001-a/log");
  mkdirSync(log, { recursive: true });
  chmodSync(log, 0o755);
  const src = transcript();
  chmodSync(src, 0o644);
  runHook(wt, { hook_event_name: "Stop", session_id: "s1", agent_type: "factory-lead", transcript_path: src });
  runHook(wt, { hook_event_name: "SubagentStop", session_id: "s1", agent_id: "ag9", agent_type: "factory-code-reviewer",
    agent_transcript_path: src });
  runHook(wt, { hook_event_name: "SubagentStop", session_id: "s1", agent_id: "bg-7", agent_type: "factory-code-reviewer",
    transcript_path: src });
  for (const f of ["lead-s1", "factory-code-reviewer-ag9", "factory-code-reviewer-bg-7"]) {
    const copy = join(log, `${f}.transcript.jsonl`);
    assert.equal(readFileSync(copy, "utf8"), "{\"a\":1}\n", f);
    assert.equal(statSync(copy).mode & 0o777, 0o600, f);
  }
  assert.equal(statSync(src).mode & 0o777, 0o644, "the source keeps its mode");
});

test("AC3 a failed cache rename leaves no temp file and still names the agent", async () => {
  const { repo, worktree } = await setup();
  const log = join(repo, "factory/jobs/001-a/log");
  mkdirSync(join(log, ".terminal-t9.json"), { recursive: true });
  runHook(worktree("factory-001-a"), post, { PATH: hcName("dev-001-t1-x").PATH, HC_TERMINAL_ID: "t9" });
  assert.equal(lines(join(log, "developer-t1-x-s1.jsonl"))[0].agent, "developer-t1-x");
  assert.deepEqual(readdirSync(log).filter((f) => /\.\d+$/.test(f)), []);
});

// Job 010: a pi child knows its agent from PI_CODE_AGENT_HOOKS (the .pi/agents copies have `hooks: {}`),
// and big tool responses are cut in the log.
/** @param {unknown} hooks the PI_CODE_AGENT_HOOKS value, JSON-encoded unless a string @returns {Record<string, string>} */
const piChildEnv = (hooks) => ({ PI_CODE_SUBAGENT: "1", PI_CODE_AGENT_HOOKS: typeof hooks === "string" ? hooks : JSON.stringify(hooks) });
const codeChild = { agent: "factory-code-reviewer", id: "fg-1a2b3c4d", hooks: {} };

test("AC3 a pi child's event is logged as the agent in PI_CODE_AGENT_HOOKS, hc never asked", async () => {
  const { repo, worktree } = await setup();
  const log = join(repo, "factory/jobs/001-a/log");
  const hc = hcName("lead-001");
  runHook(worktree("factory-001-a"), { ...post, session_id: "abc" }, { PATH: hc.PATH, HC_TERMINAL_ID: "t9", ...piChildEnv(codeChild) });
  const [l, ...rest] = lines(join(log, "factory-code-reviewer-fg-1a2b3c4d.jsonl"));
  assert.equal(rest.length, 0);
  assert.deepEqual([l.agent, l.job, l.task], ["factory-code-reviewer", "001-a", null]);
  assert.ok(!existsSync(join(log, "lead-abc.jsonl")));
  assert.deepEqual(hc.calls(), []);
  assert.deepEqual(readdirSync(log).filter((f) => !f.startsWith(".")), ["factory-code-reviewer-fg-1a2b3c4d.jsonl"]);
});

test("AC3 the lead's SubagentStart and the child's events share one file, in order", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const log = join(repo, "factory/jobs/001-a/log");
  runHook(wt, { hook_event_name: "SubagentStart", session_id: "pi-lead", agent_id: "fg-1a2b3c4d", agent_type: "factory-code-reviewer" });
  runHook(wt, { ...post, session_id: "abc" }, piChildEnv(codeChild));
  const ls = lines(join(log, "factory-code-reviewer-fg-1a2b3c4d.jsonl"));
  assert.deepEqual(ls.map((l) => l.hook_event_name), ["SubagentStart", "PostToolUse"]);
  assert.deepEqual(ls.map((l) => l.agent), ["factory-code-reviewer", "factory-code-reviewer"]);
});

test("AC3 a background child in a task worktree, no mapping entry: its id names the file", async () => {
  const { repo, worktree } = await setup();
  const log = join(repo, "factory/jobs/001-a/log");
  const env = piChildEnv({ agent: "factory-security-reviewer", id: "bg-7", hooks: {} });
  runHook(worktree("factory-001-a-t1-x"), { ...post, session_id: "pi-code-bg-7" }, env);
  const [l] = lines(join(log, "factory-security-reviewer-bg-7.jsonl"));
  assert.deepEqual([l.agent, l.job, l.task], ["factory-security-reviewer", "001-a", "t1-x"]);
});

test("AC3 with a mapping entry too, the background child's events join its SubagentStart file", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const log = join(repo, "factory/jobs/001-a/log");
  runHook(wt, piStart);
  runHook(wt, piPost, piChildEnv({ agent: "factory-code-reviewer", id: "bg-7", hooks: {} }));
  assert.deepEqual(lines(join(log, "factory-code-reviewer-bg-7.jsonl")).map((l) => l.hook_event_name), ["SubagentStart", "PostToolUse"]);
  assert.ok(!existsSync(join(log, "factory-code-reviewer-pi-code-bg-7.jsonl")));
});

test("AC3 without an id the session names the file; a child's Stop and SessionEnd copy its transcript to the same base", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const log = join(repo, "factory/jobs/001-a/log");
  for (const id of [undefined, "", 7]) {
    runHook(wt, { ...post, session_id: "s8" }, piChildEnv({ agent: "factory-architect", id, hooks: {} }));
  }
  assert.equal(lines(join(log, "factory-architect-s8.jsonl")).length, 3);
  const env = piChildEnv(codeChild);
  runHook(wt, { hook_event_name: "Stop", session_id: "abc", transcript_path: transcript("{\"stop\":1}\n") }, env);
  const kept = join(log, "factory-code-reviewer-fg-1a2b3c4d.transcript.jsonl");
  assert.equal(readFileSync(kept, "utf8"), "{\"stop\":1}\n");
  assert.equal(statSync(kept).mode & 0o777, 0o600);
  runHook(wt, { hook_event_name: "SessionEnd", session_id: "abc", transcript_path: transcript("{\"end\":1}\n") }, env);
  assert.equal(readFileSync(kept, "utf8"), "{\"end\":1}\n");
  runHook(wt, { hook_event_name: "Stop", session_id: "s9", transcript_path: transcript("{\"s9\":1}\n") },
    piChildEnv({ agent: "factory-architect", hooks: {} }));
  assert.equal(readFileSync(join(log, "factory-architect-s9.transcript.jsonl"), "utf8"), "{\"s9\":1}\n");
});

test("AC4 bad or missing child env: agent subagent, silent, exit 0, hc never asked", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const log = join(repo, "factory/jobs/001-a/log");
  const hc = hcName("lead-001");
  const bad = [undefined, "{not json", "null", "[1]", "\"x\"", "7", JSON.stringify({ hooks: {} }), JSON.stringify({ agent: "" }),
    JSON.stringify({ agent: 7, id: "fg-1" }), JSON.stringify({ agent: ["a"] })];
  for (const [i, hooks] of bad.entries()) {
    /** @type {Record<string, string>} */
    const env = { PATH: hc.PATH, HC_TERMINAL_ID: "t9", PI_CODE_SUBAGENT: "1" };
    if (hooks !== undefined) env.PI_CODE_AGENT_HOOKS = hooks;
    runHook(wt, { ...post, session_id: `s${i}` }, env);
    assert.equal(lines(join(log, `subagent-s${i}.jsonl`))[0].agent, "subagent", String(hooks));
    assert.ok(!existsSync(join(log, `lead-s${i}.jsonl`)), String(hooks));
  }
  assert.deepEqual(hc.calls(), []);
  assert.ok(!existsSync(join(log, ".terminal-t9.json")));
});

test("AC4 bad child env with a recorded pi-code-bg session keeps its type from the mapping", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const log = join(repo, "factory/jobs/001-a/log");
  const hc = hcName("lead-001");
  runHook(wt, piStart);
  runHook(wt, piPost, { PATH: hc.PATH, HC_TERMINAL_ID: "t9", ...piChildEnv("{not json") });
  assert.equal(lines(join(log, "factory-code-reviewer-pi-code-bg-7.jsonl"))[0].agent, "factory-code-reviewer");
  runHook(wt, { ...piPost, session_id: "pi-code-bg-8" }, { PATH: hc.PATH, HC_TERMINAL_ID: "t9", PI_CODE_SUBAGENT: "1" });
  assert.equal(lines(join(log, "subagent-pi-code-bg-8.jsonl"))[0].agent, "subagent");
  assert.deepEqual(hc.calls(), []);
});

test("AC4 an agent_id or agent_type on the event wins over the child env", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const log = join(repo, "factory/jobs/001-a/log");
  const env = piChildEnv(codeChild);
  runHook(wt, { ...post, agent_type: "factory-lead" }, env);
  runHook(wt, { ...post, session_id: "s2", agent_id: "ag9", agent_type: "factory-ux-reviewer" }, env);
  assert.equal(lines(join(log, "lead-s1.jsonl"))[0].agent, "lead");
  assert.equal(lines(join(log, "factory-ux-reviewer-ag9.jsonl"))[0].agent, "factory-ux-reviewer");
  assert.ok(!existsSync(join(log, "factory-code-reviewer-fg-1a2b3c4d.jsonl")));
});

test("AC4 unsafe agent and id stay inside the log dir, the line keeps the original agent", async () => {
  const { repo, worktree } = await setup();
  const jobDir = join(repo, "factory/jobs/001-a");
  runHook(worktree("factory-001-a"), post, piChildEnv({ agent: "a/b", id: "c/../d", hooks: {} }));
  assert.deepEqual(readdirSync(jobDir), ["log"]);
  assert.deepEqual(readdirSync(join(jobDir, "log")), ["a_b-c_.._d.jsonl"]);
  assert.equal(lines(join(jobDir, "log/a_b-c_.._d.jsonl"))[0].agent, "a/b");
});

test("AC4 PI_CODE_AGENT_HOOKS without PI_CODE_SUBAGENT=1 is routed as today", async () => {
  const { repo, worktree } = await setup();
  const log = join(repo, "factory/jobs/001-a/log");
  const hooks = JSON.stringify(codeChild);
  const hc = hcName("lead-001");
  runHook(worktree("factory-001-a"), post, { PATH: hc.PATH, HC_TERMINAL_ID: "t9", PI_CODE_AGENT_HOOKS: hooks });
  assert.equal(lines(join(log, "lead-s1.jsonl"))[0].agent, "lead");
  assert.equal(hc.calls().length, 1);
  runHook(worktree("factory-001-a"), { ...post, session_id: "s2", agent_type: "factory-lead" },
    { PI_CODE_AGENT_HOOKS: hooks, PI_CODE_SUBAGENT: "0" });
  assert.equal(lines(join(log, "lead-s2.jsonl"))[0].agent, "lead");
  runHook(worktree("factory-001-a-t1-x"), { ...post, session_id: "s3" }, { PI_CODE_AGENT_HOOKS: hooks });
  assert.equal(lines(join(log, "developer-t1-x-s3.jsonl"))[0].agent, "developer-t1-x");
  assert.ok(!existsSync(join(log, "factory-code-reviewer-fg-1a2b3c4d.jsonl")));
});

test("AC5 a tool_response longer than 32768 JSON characters is cut, everything else stays", async () => {
  const { repo, worktree } = await setup();
  const log = join(repo, "factory/jobs/001-a/log");
  const response = { content: "a".repeat(40000) };
  const src = transcript();
  runHook(worktree("factory-001-a"), { ...post, agent_type: "factory-lead", tool_response: response });
  const text = readFileSync(join(log, "lead-s1.jsonl"), "utf8");
  assert.ok(text.length < 6000, String(text.length));
  const [l] = lines(join(log, "lead-s1.jsonl"));
  assert.deepEqual(l.tool_response, { truncated_by_factory_log: true, chars: 40014, head: JSON.stringify(response).slice(0, 4096) });
  assert.ok(l.tool_response.head.startsWith("{\"content\":\"aaa"));
  assert.deepEqual([l.tool_name, l.tool_input, l.duration_ms, l.agent], ["Bash", { command: "ls" }, 12, "lead"]);
  // Under pi too, and the routing and the transcript copy still see the whole input.
  runHook(worktree("factory-001-a"), { hook_event_name: "Stop", session_id: "abc", transcript_path: src, tool_response: response },
    piChildEnv(codeChild));
  assert.equal(lines(join(log, "factory-code-reviewer-fg-1a2b3c4d.jsonl"))[0].tool_response.chars, 40014);
  assert.ok(existsSync(join(log, "factory-code-reviewer-fg-1a2b3c4d.transcript.jsonl")));
});

test("AC5 a tool_response of exactly 32768 JSON characters, or none, is logged unchanged", async () => {
  const { repo, worktree } = await setup();
  const log = join(repo, "factory/jobs/001-a/log");
  const response = { content: "a".repeat(32768 - 14) };
  assert.equal(JSON.stringify(response).length, 32768);
  runHook(worktree("factory-001-a"), { ...post, agent_type: "factory-lead", tool_response: response });
  assert.deepEqual(lines(join(log, "lead-s1.jsonl"))[0].tool_response, response);
  const { tool_response: _, ...noResponse } = post;
  runHook(worktree("factory-001-a"), { ...noResponse, session_id: "s2", agent_type: "factory-lead" });
  assert.ok(!("tool_response" in lines(join(log, "lead-s2.jsonl"))[0]));
  runHook(worktree("factory-001-a"), { ...post, session_id: "s3", agent_type: "factory-lead", tool_response: "x".repeat(40000) });
  assert.equal(lines(join(log, "lead-s3.jsonl"))[0].tool_response.chars, 40002);
});

test("less-waiting AC16 a fork with the session's own agent_type goes into the session's file, without a transcript copy", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const src = join(mkdtempSync(join(tmpdir(), "fx-tr-")), "fork.jsonl");
  writeFileSync(src, "{\"fork\":1}\n");
  const log = join(repo, "factory/jobs/001-a/log");
  runHook(wt, { hook_event_name: "SubagentStop", session_id: "s1", agent_id: "a013", agent_type: "factory-lead",
    agent_transcript_path: src, last_assistant_message: "go" });
  const files = readdirSync(log);
  assert.deepEqual(files, ["lead-s1.jsonl"]);
  assert.equal(lines(join(log, "lead-s1.jsonl"))[0].agent, "lead");
  const tw = worktree("factory-001-a-t1-x");
  runHook(tw, { hook_event_name: "SubagentStop", session_id: "s2", agent_id: "a014", agent_type: "factory-developer", agent_transcript_path: src });
  assert.ok(readdirSync(log).includes("developer-t1-x-s2.jsonl"));
  assert.ok(!readdirSync(log).some((f) => f.includes("a014")));
});

test("less-waiting AC16 a real subagent still gets its own file", async () => {
  const { repo, worktree } = await setup();
  runHook(worktree("factory-001-a"), { hook_event_name: "SubagentStop", session_id: "s1", agent_id: "a1", agent_type: "factory-architect" });
  assert.ok(existsSync(join(repo, "factory/jobs/001-a/log/factory-architect-a1.jsonl")));
});

// Codex: the main checkout's hooks.json runs the script with `codex`; there is no CLAUDE_PROJECT_DIR,
// the event's cwd is the session's folder.
/** @param {string} cwd @param {Record<string, unknown>} extra */
const codexEvent = (cwd, extra) => ({ ...post, session_id: "019s", turn_id: "019t", model: "gpt", permission_mode: "default", cwd, ...extra });

test("codex: a subagent's event goes to its agent_type's file in the job's log", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  runHook(undefined, codexEvent(wt, { agent_id: "019a", agent_type: "factory-code-reviewer" }), {}, ["codex"]);
  const [l] = lines(join(repo, "factory/jobs/001-a/log/factory-code-reviewer-019a.jsonl"));
  assert.equal(l.agent, "factory-code-reviewer");
  assert.equal(l.job, "001-a");
});

test("codex: a main session in a task worktree is that task's developer", async () => {
  const { repo, worktree } = await setup();
  runHook(undefined, codexEvent(worktree("factory-001-a-t1-ui"), {}), {}, ["codex"]);
  const [l] = lines(join(repo, "factory/jobs/001-a/log/developer-t1-ui-019s.jsonl"));
  assert.equal(l.task, "t1-ui");
});

test("codex: SubagentStop copies the child's transcript from agent_transcript_path", async () => {
  const { repo, worktree } = await setup();
  const wt = worktree("factory-001-a");
  const child = join(mkdtempSync(join(tmpdir(), "fx-cx-")), "rollout-child.jsonl");
  writeFileSync(child, "{\"child\":true}\n");
  runHook(undefined, { hook_event_name: "SubagentStop", session_id: "019s", turn_id: "t", cwd: wt, agent_id: "019a",
    agent_type: "factory-code-reviewer", transcript_path: "/nonexistent/parent.jsonl", agent_transcript_path: child }, {}, ["codex"]);
  assert.equal(readFileSync(join(repo, "factory/jobs/001-a/log/factory-code-reviewer-019a.transcript.jsonl"), "utf8"), "{\"child\":true}\n");
});

test("codex: without the codex argument and without CLAUDE_PROJECT_DIR nothing is written", async () => {
  const { repo, worktree } = await setup();
  runHook(undefined, codexEvent(worktree("factory-001-a"), { agent_type: "factory-lead" }));
  assert.ok(!existsSync(join(repo, "factory/jobs/001-a/log")));
});
