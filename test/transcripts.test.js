import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { saveTranscripts } from "../src/transcripts.js";
import { fakeCtx } from "./helpers/fake-ctx.js";

/** A temp home with the three transcript roots and a job's log folder. */
function setup() {
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  for (const d of [".claude/projects", ".codex/sessions", ".pi/agent/sessions"]) mkdirSync(join(home, d), { recursive: true });
  const logDir = join(mkdtempSync(join(tmpdir(), "fx-job-")), "log");
  mkdirSync(logDir);
  return { home, logDir, ctx: fakeCtx({ cwd: logDir, home }) };
}
/** @param {string} path @param {string} text */
function write(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
/** A log whose last event (after an older one and a torn line) points to `transcript`. @param {string} logDir @param {string} name @param {object} last */
function log(logDir, name, last) {
  const older = { hook_event_name: "PreToolUse", agent: "lead", transcript_path: "/nowhere/old.jsonl" };
  write(join(logDir, name), `${JSON.stringify(older)}\n${JSON.stringify({ hook_event_name: "PostToolUse", ...last })}\n{"torn`);
}

for (const [kind, rel] of [["codex", ".codex/sessions/2026/12/21/rollout-1.jsonl"], ["claude", ".claude/projects/-repo/s1.jsonl"],
  ["pi", ".pi/agent/sessions/--repo--/s1.jsonl"]]) {
  test(`a session agent's ${kind} transcript larger than its copy replaces the copy, mode 0600`, async () => {
    const { home, logDir, ctx } = setup();
    write(join(home, rel), "line 1\nline 2\nline 3\n");
    log(logDir, "lead-s1.jsonl", { agent: "lead", transcript_path: join(home, rel) });
    write(join(logDir, "lead-s1.transcript.jsonl"), "line 1\n");
    assert.deepEqual(await saveTranscripts(ctx, logDir), []);
    const copy = join(logDir, "lead-s1.transcript.jsonl");
    assert.equal(readFileSync(copy, "utf8"), "line 1\nline 2\nline 3\n");
    assert.equal(statSync(copy).mode & 0o777, 0o600);
  });
}

test("a developer's transcript without a copy yet is copied", async () => {
  const { home, logDir, ctx } = setup();
  const src = join(home, ".codex/sessions/r.jsonl");
  write(src, "x\n");
  log(logDir, "developer-t1-api-s2.jsonl", { agent: "developer-t1-api", transcript_path: src });
  assert.deepEqual(await saveTranscripts(ctx, logDir), []);
  assert.equal(readFileSync(join(logDir, "developer-t1-api-s2.transcript.jsonl"), "utf8"), "x\n");
});

test("a source no larger than the copy: equal is kept silently, smaller with a warning", async () => {
  const { home, logDir, ctx } = setup();
  const src = join(home, ".codex/sessions/r.jsonl");
  write(src, "short\n");
  log(logDir, "lead-a.jsonl", { agent: "lead", transcript_path: src });
  write(join(logDir, "lead-a.transcript.jsonl"), "short\n");
  log(logDir, "lead-b.jsonl", { agent: "lead", transcript_path: src });
  write(join(logDir, "lead-b.transcript.jsonl"), "a longer copy\n");
  const w = await saveTranscripts(ctx, logDir);
  assert.equal(w.length, 1);
  assert.match(w[0], /lead-b\.jsonl.*smaller/);
  assert.equal(readFileSync(join(logDir, "lead-b.transcript.jsonl"), "utf8"), "a longer copy\n");
});

test("paths outside the roots, links and hard links are not copied: one warning each, no throw", async () => {
  const { home, logDir, ctx } = setup();
  const outside = join(mkdtempSync(join(tmpdir(), "fx-out-")), "secret.jsonl");
  write(outside, "secret\n");
  write(join(home, "etc/x"), "secret\n");
  symlinkSync(outside, join(home, ".codex/sessions/link.jsonl"));
  write(join(home, ".codex/sessions/orig.jsonl"), "secret\n");
  linkSync(join(home, ".codex/sessions/orig.jsonl"), join(home, ".codex/sessions/hard.jsonl"));
  const cases = {
    "lead-tmp.jsonl": outside,
    "lead-dots.jsonl": join(home, ".codex/sessions/../../etc/x"),
    "lead-link.jsonl": join(home, ".codex/sessions/link.jsonl"),
    "lead-hard.jsonl": join(home, ".codex/sessions/hard.jsonl"),
    "lead-rel.jsonl": ".codex/sessions/orig.jsonl",
  };
  for (const [name, path] of Object.entries(cases)) log(logDir, name, { agent: "lead", transcript_path: path });
  const w = await saveTranscripts(ctx, logDir);
  assert.equal(w.length, Object.keys(cases).length, w.join("\n"));
  for (const name of Object.keys(cases)) {
    assert.ok(w.some((l) => l.includes(name)), name);
    assert.equal(existsSync(join(logDir, name.replace(/\.jsonl$/, ".transcript.jsonl"))), false, name);
  }
});

test("a root that is itself a symlink is judged by its real path", async () => {
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const real = mkdtempSync(join(tmpdir(), "fx-codex-"));
  mkdirSync(join(home, ".codex"));
  symlinkSync(real, join(home, ".codex/sessions"));
  const logDir = mkdtempSync(join(tmpdir(), "fx-log-"));
  write(join(real, "r.jsonl"), "x\n");
  log(logDir, "lead-s.jsonl", { agent: "lead", transcript_path: join(home, ".codex/sessions/r.jsonl") });
  assert.deepEqual(await saveTranscripts(fakeCtx({ cwd: logDir, home }), logDir), []);
  assert.equal(readFileSync(join(logDir, "lead-s.transcript.jsonl"), "utf8"), "x\n");
});

test("a subagent's log (events with agent_id) and other files are not touched", async () => {
  const { home, logDir, ctx } = setup();
  const src = join(home, ".claude/projects/-repo/s1.jsonl");
  write(src, "lead transcript\n");
  const sub = { agent: "factory-code-reviewer", agent_id: "a1", transcript_path: src };
  write(join(logDir, "factory-code-reviewer-a1.jsonl"), `${JSON.stringify({ hook_event_name: "SubagentStart", ...sub })}\n${JSON.stringify({ hook_event_name: "PostToolUse", ...sub })}\n`);
  write(join(logDir, "lead-s1.transcript.jsonl"), JSON.stringify({ transcript_path: src }) + "\n");
  write(join(logDir, ".subagents.json"), "{}\n");
  assert.deepEqual(await saveTranscripts(ctx, logDir), []);
  assert.equal(existsSync(join(logDir, "factory-code-reviewer-a1.transcript.jsonl")), false);
  assert.equal(existsSync(join(logDir, "lead-s1.transcript.transcript.jsonl")), false);
});

test("a fork's events at the end of a session's log do not hide the session's transcript", async () => {
  const { home, logDir, ctx } = setup();
  const src = join(home, ".claude/projects/-repo/s1.jsonl");
  write(src, "lead transcript\n");
  const session = { hook_event_name: "PostToolUse", agent: "lead", transcript_path: src };
  const fork = { hook_event_name: "PostToolUse", agent: "lead", agent_id: "f1", agent_type: "factory-lead", transcript_path: join(home, ".claude/projects/-repo/fork.jsonl") };
  write(join(logDir, "lead-s1.jsonl"), `${JSON.stringify(session)}\n${JSON.stringify(fork)}\n`);
  assert.deepEqual(await saveTranscripts(ctx, logDir), []);
  assert.equal(readFileSync(join(logDir, "lead-s1.transcript.jsonl"), "utf8"), "lead transcript\n");
});

test("warnings quote the agent-written path and log name, cut to 200 characters", async () => {
  const { logDir, ctx } = setup();
  const long = `/nowhere/${"x".repeat(300)}\nfake line`;
  log(logDir, "lead-q.jsonl", { agent: "lead", transcript_path: long });
  const w = await saveTranscripts(ctx, logDir);
  assert.equal(w.length, 1);
  assert.ok(w[0].startsWith(`transcript of ${JSON.stringify("lead-q.jsonl")} not saved: ${JSON.stringify(long).slice(0, 200)} is missing`), w[0]);
  assert.ok(!w[0].includes("\n"));
});

test("a log that is a symlink or hard link is skipped with a warning", async () => {
  const { home, logDir, ctx } = setup();
  const src = join(home, ".codex/sessions/r.jsonl");
  write(src, "x\n");
  const other = join(mkdtempSync(join(tmpdir(), "fx-out-")), "l.jsonl");
  write(other, JSON.stringify({ agent: "lead", transcript_path: src }) + "\n");
  symlinkSync(other, join(logDir, "lead-link.jsonl"));
  linkSync(other, join(logDir, "lead-hard.jsonl"));
  const w = await saveTranscripts(ctx, logDir);
  assert.equal(w.length, 2, w.join("\n"));
  assert.equal(existsSync(join(logDir, "lead-link.transcript.jsonl")), false);
  assert.equal(existsSync(join(logDir, "lead-hard.transcript.jsonl")), false);
});

test("no log folder: nothing to do", async () => {
  const { logDir, ctx } = setup();
  assert.deepEqual(await saveTranscripts(ctx, join(logDir, "missing")), []);
});

test("a log folder that is a symlink is refused with a warning", async () => {
  const { logDir, ctx } = setup();
  const link = join(dirname(logDir), "log2");
  symlinkSync(logDir, link);
  const w = await saveTranscripts(ctx, link);
  assert.equal(w.length, 1);
});
