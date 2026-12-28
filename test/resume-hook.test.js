import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { encodeSequence, findClaude, isMain, keptFlags, resume } from "../templates/claude/hooks/factory-resume.mjs";
import { JOB_PART, taskPart, tempRoot } from "../src/temp-folder.js";

const SCRIPT = fileURLToPath(new URL("../templates/claude/hooks/factory-resume.mjs", import.meta.url));
const TOKEN = "dummy-token-replace-me-0";
const NOW = 1795543200_000;

/** @typedef {{pid: number, ppid: number, comm: string, cmdline: string[], fd0?: string, cwd?: string}} Proc */

/** A fake /proc with the given processes. @param {Proc[]} procs @returns {string} */
function procTree(procs) {
  const root = mkdtempSync(join(tmpdir(), "fx-proc-"));
  for (const p of procs) {
    const dir = join(root, String(p.pid));
    mkdirSync(join(dir, "fd"), { recursive: true });
    writeFileSync(join(dir, "stat"), `${p.pid} (${p.comm}) S ${p.ppid} 1 1 0`);
    writeFileSync(join(dir, "comm"), `${p.comm}\n`);
    writeFileSync(join(dir, "cmdline"), `${p.cmdline.join("\0")}\0`);
    if (p.fd0) symlinkSync(p.fd0, join(dir, "fd/0"));
    if (p.cwd) symlinkSync(p.cwd, join(dir, "cwd"));
  }
  return root;
}

const LEAD = ["claude", "--permission-mode", "auto", "--agent", "factory-lead", "do the job"];

/** hook (100) → sh (90) → claude (80) → 1; the hook starts its walk at its parent, 90. @param {Partial<Proc>} [claude] */
function standardTree(claude = {}) {
  return procTree([
    { pid: 100, ppid: 90, comm: "node", cmdline: ["node", "factory-resume.mjs"] },
    { pid: 90, ppid: 80, comm: "sh", cmdline: ["sh", "-c", "node …"] },
    { pid: 80, ppid: 1, comm: "claude", cmdline: LEAD, fd0: "/dev/pts/7", cwd: "/home/u/repo", ...claude },
  ]);
}

/** A temp home with settings.json (an object, raw text, or none). @param {object|string|null} settings */
function home(settings) {
  const h = mkdtempSync(join(tmpdir(), "fx-home-"));
  if (settings !== null) {
    mkdirSync(join(h, ".config/factory"), { recursive: true });
    writeFileSync(join(h, ".config/factory/settings.json"), typeof settings === "string" ? settings : JSON.stringify(settings));
  }
  return h;
}

/**
 * @param {{settings?: object|string|null, env?: Record<string, string|undefined>, procRoot?: string, platform?: string,
 *   writeTty?: (path: string, text: string) => void}} [o]
 */
function deps(o = {}) {
  /** @type {{path: string, text: string}[]} */
  const writes = [];
  return {
    writes,
    deps: {
      platform: o.platform ?? "linux",
      home: home(o.settings === undefined ? { resume: true } : o.settings),
      env: o.env ?? { OSC7577_TOKEN: TOKEN },
      procRoot: o.procRoot ?? standardTree(),
      startPid: 90,
      now: NOW,
      writeTty: o.writeTty ?? ((/** @type {string} */ path, /** @type {string} */ text) => { writes.push({ path, text }); }),
    },
  };
}

/** The key=value fields of a sequence, mac checked. @param {string} seq */
function parse(seq) {
  const m = /^\x1b\]7577;(.*):mac=([0-9a-f]{64})\x1b\\$/.exec(seq);
  assert.ok(m, `not an OSC 7577 sequence: ${JSON.stringify(seq)}`);
  assert.equal(m[2], createHash("sha256").update(`${m[1]}:${TOKEN}`).digest("hex"));
  /** @type {Record<string, string>} */
  const f = {};
  for (const pair of m[1].split(":")) { const i = pair.indexOf("="); f[pair.slice(0, i)] = pair.slice(i + 1); }
  return f;
}
const unb64 = (/** @type {string} */ s) => Buffer.from(s, "base64").toString("utf8");
const argvOf = (/** @type {string} */ seq) => parse(seq).argv.split(",").map(unb64);

const START = { hook_event_name: "SessionStart", session_id: "s-1" };

test("AC1 encodeSequence report", () => {
  const body = "pid=4242:time=1795543200:argv=Y2xhdWRl,LS1yZXN1bWU=,YWJj:cwd=L2hvbWUvdS9yZXBv";
  const mac = createHash("sha256").update(`${body}:${TOKEN}`).digest("hex");
  assert.equal(encodeSequence({ pid: 4242, time: 1795543200, argv: ["claude", "--resume", "abc"], cwd: "/home/u/repo" }, TOKEN),
    `\x1b]7577;${body}:mac=${mac}\x1b\\`);
});

test("AC1 encodeSequence clear", () => {
  const body = "pid=4242:time=1795543200:clear=1";
  const mac = createHash("sha256").update(`${body}:${TOKEN}`).digest("hex");
  assert.equal(encodeSequence({ pid: 4242, time: 1795543200, clear: true }, TOKEN), `\x1b]7577;${body}:mac=${mac}\x1b\\`);
});

test("AC2 keptFlags keeps the agent flags and drops the prompt", () => {
  assert.deepEqual(keptFlags(["--permission-mode", "auto", "--agent", "factory-lead", "prompt"]),
    ["--permission-mode", "auto", "--agent", "factory-lead"]);
  assert.deepEqual(keptFlags(["--model=opus", "--resume", "x", "--continue", "--dangerously-skip-permissions", "--verbose"]),
    ["--model=opus", "--dangerously-skip-permissions"]);
  assert.deepEqual(keptFlags(["--agent", "factory-lead", "--effort", "medium", "prompt"]), ["--agent", "factory-lead", "--effort", "medium"]);
  assert.deepEqual(keptFlags(["--effort=high", "prompt"]), ["--effort=high"]);
  assert.deepEqual(keptFlags(["--agent", "factory-lead", "--model", "sonnet", "--effort", "medium", "--agents", `{"a":"${"x".repeat(20000)}"}`, "prompt"]),
    ["--agent", "factory-lead", "--model", "sonnet", "--effort", "medium"]);
});

test("AC3 no sequence for control characters or an oversized sequence", () => {
  const msg = { pid: 1, time: 2 };
  assert.equal(encodeSequence({ ...msg, argv: ["claude", "a\u0007b"], cwd: "/x" }, TOKEN), null);
  assert.equal(encodeSequence({ ...msg, argv: ["claude"], cwd: "/x\u0085" }, TOKEN), null);
  assert.equal(encodeSequence({ ...msg, argv: Array.from({ length: 40 }, () => "x".repeat(60)), cwd: "/x" }, TOKEN), null);
});

test("AC4 SessionStart reports the kept flags and --resume <id> to Claude's pty", () => {
  const d = deps();
  const r = resume(START, d.deps);
  assert.equal(d.writes.length, 1);
  assert.equal(d.writes[0].path, "/dev/pts/7");
  assert.deepEqual(r, { tty: "/dev/pts/7", sequence: d.writes[0].text });
  const f = parse(d.writes[0].text);
  assert.deepEqual(argvOf(d.writes[0].text), ["claude", "--permission-mode", "auto", "--agent", "factory-lead", "--resume", "s-1"]);
  assert.equal(unb64(f.cwd), "/home/u/repo");
  assert.equal(f.pid, "80");
  assert.equal(f.time, String(Math.floor(NOW / 1000)));
});

test("AC4 SessionEnd after a normal quit clears; other reasons write nothing", () => {
  const d = deps();
  resume({ hook_event_name: "SessionEnd", reason: "prompt_input_exit" }, d.deps);
  assert.equal(d.writes.length, 1);
  const f = parse(d.writes[0].text);
  assert.equal(f.clear, "1");
  assert.equal(f.pid, "80");
  assert.equal(f.argv, undefined);
  for (const reason of ["other", "clear", undefined]) {
    const e = deps();
    assert.equal(resume({ hook_event_name: "SessionEnd", reason }, e.deps), null);
    assert.equal(e.writes.length, 0, String(reason));
  }
});

/** @type {[string, Parameters<typeof deps>[0], object?][]} */
const NOTHING = [
  ["settings missing", { settings: null }],
  ["resume false", { settings: { resume: false } }],
  ["resume as a string", { settings: { resume: "true" } }],
  ["resume as a number", { settings: { resume: 1 } }],
  ["settings broken", { settings: "{" }],
  ["token missing", { env: {} }],
  ["token malformed", { env: { OSC7577_TOKEN: "short" } }],
  ["subagent", {}, { ...START, agent_id: "a1" }],
  ["session id that looks like a flag", {}, { ...START, session_id: "--dangerously-skip-permissions" }],
  ["session id with a space", {}, { ...START, session_id: "a b" }],
  ["pi subagent", { env: { OSC7577_TOKEN: TOKEN, PI_CODE_SUBAGENT: "1" } }],
  ["pi agent hooks", { env: { OSC7577_TOKEN: TOKEN, PI_CODE_AGENT_HOOKS: "{}" } }],
  ["no claude process", { procRoot: procTree([
    { pid: 90, ppid: 1, comm: "pi", cmdline: ["pi"], fd0: "/dev/pts/7" }]) }],
  ["print mode", { procRoot: standardTree({ cmdline: ["claude", "-p", "hi"] }) }],
  ["no terminal", { procRoot: standardTree({ fd0: "pipe:[123]" }) }],
  ["not linux", { platform: "darwin" }],
  ["the pty write throws", { writeTty: () => { throw new Error("ENXIO"); } }],
];
for (const [name, o, event] of NOTHING) {
  test(`AC5 nothing written: ${name}`, () => {
    const d = deps(o);
    assert.equal(resume(event ?? START, d.deps), null);
    assert.equal(d.writes.length, 0);
  });
}

test("npm Claude: process.title wiped the arguments, so the flags come from the event", () => {
  const d = deps({ procRoot: standardTree({ cmdline: ["claude", "", "", "", "", ""] }) });
  resume({ ...START, permission_mode: "auto", agent_type: "factory-lead", model: "claude-opus-5-5[1m]" }, d.deps);
  assert.deepEqual(argvOf(d.writes[0].text),
    ["claude", "--permission-mode", "auto", "--agent", "factory-lead", "--model", "claude-opus-5-5[1m]", "--resume", "s-1"]);
});

test("npm Claude: event values that are not plain words are left out", () => {
  const d = deps({ procRoot: standardTree({ cmdline: ["claude", "", ""] }) });
  resume({ ...START, permission_mode: "--dangerously-skip-permissions", agent_type: "a b", model: 7 }, d.deps);
  assert.deepEqual(argvOf(d.writes[0].text), ["claude", "--resume", "s-1"]);
});

test("the cmdline's flags win over the event's", () => {
  const d = deps();
  resume({ ...START, permission_mode: "default", agent_type: "other" }, d.deps);
  assert.deepEqual(argvOf(d.writes[0].text), ["claude", "--permission-mode", "auto", "--agent", "factory-lead", "--resume", "s-1"]);
});

test("Claude run by node is found by its cli.js as the script", () => {
  const procRoot = procTree([
    { pid: 90, ppid: 80, comm: "sh", cmdline: ["sh"] },
    { pid: 80, ppid: 1, comm: "node", cmdline: ["node", "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js", "--agent", "x"], fd0: "/dev/pts/7" },
  ]);
  assert.equal(findClaude(procRoot, 90)?.pid, 80);
});

test("a node process with claude only in a later argument is not Claude", () => {
  const procRoot = procTree([
    { pid: 90, ppid: 80, comm: "sh", cmdline: ["sh"] },
    { pid: 80, ppid: 1, comm: "node", cmdline: ["node", "/opt/pi/cli.js", "/tmp/claude"], fd0: "/dev/pts/7" },
  ]);
  assert.equal(findClaude(procRoot, 90), null);
});

test("the walk passes only shells: a pi run inside a Claude Bash call reports nothing for the outer Claude", () => {
  const d = deps({ procRoot: procTree([
    { pid: 90, ppid: 85, comm: "sh", cmdline: ["sh"] },
    { pid: 85, ppid: 82, comm: "node", cmdline: ["node", "/usr/bin/pi", "-p", "x"] },
    { pid: 82, ppid: 80, comm: "bash", cmdline: ["bash"] },
    { pid: 80, ppid: 1, comm: "claude", cmdline: LEAD, fd0: "/dev/pts/7", cwd: "/home/u/repo" }]) });
  assert.equal(resume(START, d.deps), null);
  assert.equal(d.writes.length, 0);
});

test("isMain compares real paths, so a symlinked project folder still runs the hook", () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-main-"));
  mkdirSync(join(dir, "real"));
  writeFileSync(join(dir, "real/hook.mjs"), "");
  symlinkSync(join(dir, "real"), join(dir, "link"));
  const url = pathToFileURL(realpathSync(join(dir, "real/hook.mjs"))).href;
  assert.ok(isMain(join(dir, "link/hook.mjs"), url));
  assert.ok(isMain(join(dir, "real/hook.mjs"), url));
  assert.ok(!isMain(join(dir, "real/other.mjs"), url));
  assert.ok(!isMain(undefined, url));
});

test("a resumed session reports its new id and keeps its flags", () => {
  const d = deps({ procRoot: standardTree({ cmdline: ["claude", "--resume", "old", "--agent", "a"] }) });
  resume({ ...START, session_id: "new" }, d.deps);
  assert.deepEqual(argvOf(d.writes[0].text), ["claude", "--agent", "a", "--resume", "new"]);
});

test("findClaude walks at most 8 parents", () => {
  /** @type {Proc[]} */
  const procs = Array.from({ length: 10 }, (_, i) => ({ pid: 200 - i, ppid: 199 - i, comm: "sh", cmdline: ["sh"] }));
  procs.push({ pid: 190, ppid: 1, comm: "claude", cmdline: ["claude"], fd0: "/dev/pts/1" });
  assert.equal(findClaude(procTree(procs), 200), null);
  assert.equal(findClaude(standardTree(), 90)?.pid, 80);
});

test("AC6 the script exits 0 without output on garbage", () => {
  const r = spawnSync(process.execPath, [SCRIPT], { input: "not json", encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: home({ resume: true }), OSC7577_TOKEN: TOKEN } });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "");
});

test("codex: the hook writes nothing for a codex session", () => {
  const d = deps();
  assert.equal(resume({ hook_event_name: "SessionStart", session_id: "abc", source: "startup" }, { ...d.deps, codex: true }), null);
  assert.deepEqual(d.writes, []);
});

// The hook cannot import the CLI: built with the CLI's names here, so a change of them shows up.
const temp = (/** @type {string} */ home, rest = `dv121/${taskPart("t1-contract")}`) => join(tempRoot(home), rest);

test("an agent of a job comes back with its temp folder; the variables stand before claude", () => {
  for (const part of [`dv121/${taskPart("t1-contract")}`, `dv121/${JOB_PART}`]) {
    const d = deps();
    const dir = temp(d.deps.home, part);
    d.deps.env = { OSC7577_TOKEN: TOKEN, TMPDIR: dir, CLAUDE_CODE_TMPDIR: dir };
    resume(START, d.deps);
    assert.deepEqual(argvOf(d.writes[0].text),
      ["env", `TMPDIR=${dir}`, `CLAUDE_CODE_TMPDIR=${dir}`, "claude", "--permission-mode", "auto", "--agent", "factory-lead", "--resume", "s-1"]);
  }
});

test("a folder that is no job's is not named: the human's own sessions, another place, a way out of it", () => {
  for (const make of [() => "/tmp/mine", temp, (/** @type {string} */ h) => temp(h, "dv121/../../x"), (/** @type {string} */ h) => temp(h, "dv121/t1/deeper"), (/** @type {string} */ h) => temp(h, "dv121/t1\n")]) {
    const d = deps();
    const dir = make === temp ? temp(d.deps.home, "") : make(d.deps.home);
    d.deps.env = { OSC7577_TOKEN: TOKEN, TMPDIR: dir, CLAUDE_CODE_TMPDIR: dir };
    resume(START, d.deps);
    assert.equal(argvOf(d.writes[0].text)[0], "claude", dir);
  }
});

test("with a path that makes the report too long the session still comes back, without the folder", () => {
  const d = deps();
  d.deps.home = join(d.deps.home, "x".repeat(200), "y".repeat(200), "z".repeat(200), "w".repeat(200));
  mkdirSync(join(d.deps.home, ".config/factory"), { recursive: true });
  writeFileSync(join(d.deps.home, ".config/factory/settings.json"), JSON.stringify({ resume: true }));
  const dir = temp(d.deps.home);
  d.deps.env = { OSC7577_TOKEN: TOKEN, CLAUDE_CODE_TMPDIR: dir };
  resume(START, d.deps);
  assert.equal(argvOf(d.writes[0].text)[0], "claude");
});
