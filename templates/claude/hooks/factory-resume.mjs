// @ts-check
// factory resume: Claude Code runs this on SessionStart and SessionEnd. With `resume: true` in
// ~/.config/factory/settings.json it reports `claude … --resume <session id>` to herdr-core with
// OSC 7577 (the Program Resume Protocol), so a kept terminal comes back as this session after a
// reboot instead of a shell. Claude Code does not report it itself yet (anthropics/claude-code#112408).
// It never prints anything and always exits 0: stdout would reach the agent, exit 2 would block it.
import { createHash } from "node:crypto";
import { closeSync, constants, openSync, readFileSync, readlinkSync, realpathSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const TOKEN = /^[A-Za-z0-9_-]{22,64}$/;
// The spec forbids C0 and C1 control characters in argv and cwd.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_SEQUENCE = 2048;
const MAX_PARENTS = 8;
/** Claude runs a hook through a shell; any other process between them means it is not Claude's hook. */
const SHELLS = ["sh", "bash", "dash", "zsh"];
/** A session id or an event value: a plain word, never something Claude could read as a flag. */
const WORD = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]*$/;
/** Event fields for the flags, used when Claude's arguments are gone (npm Claude sets process.title, which wipes them). */
const EVENT_FLAGS = [["--permission-mode", "permission_mode"], ["--agent", "agent_type"], ["--model", "model"]];
/** Flags that make a resumed session the same agent; everything else (prompts, --resume) is dropped. */
const VALUE_FLAGS = ["--permission-mode", "--agent", "--model", "--effort"];
const BARE_FLAGS = ["--dangerously-skip-permissions"];
/** A part of a job's temp folder, below that of all jobs. */
const JOB_TEMP = /^[a-z0-9]+\/(?:job|t\d+)$/;
/** SessionEnd reasons that mean the human ended the session: it must not come back. */
const QUIT_REASONS = ["prompt_input_exit", "logout", "exit"];

const b64 = (/** @type {string} */ s) => Buffer.from(s, "utf8").toString("base64");

/**
 * A report (argv, cwd) or a clear for the owner `pid`; `time` in seconds since the epoch.
 * @typedef {object} ResumeMsg
 * @property {number} pid
 * @property {number} time
 * @property {string[]} [argv]
 * @property {string|null} [cwd]
 * @property {boolean} [clear]
 */
/**
 * @typedef {object} ClaudeProc
 * @property {number} pid
 * @property {string[]} cmdline
 * @property {string|null} tty its pty, e.g. /dev/pts/7
 * @property {string|null} cwd
 */
/**
 * What the hook needs from the machine; tests pass a fake proc tree and record the writes.
 * `now` in milliseconds.
 * @typedef {object} Deps
 * @property {string} platform
 * @property {string} home
 * @property {Record<string, string|undefined>} env
 * @property {string} procRoot
 * @property {number} startPid
 * @property {number} now
 * @property {(path: string, text: string) => void} writeTty
 * @property {boolean} [codex] run by Codex (the argument `codex`): never resumed as claude
 */
/**
 * @typedef {object} Written
 * @property {string} tty
 * @property {string} sequence
 */

/**
 * The whole OSC 7577 sequence, or null when a value breaks the protocol's rules.
 * @param {ResumeMsg} msg @param {string} token
 * @returns {string|null}
 */
export function encodeSequence(msg, token) {
  let body = `pid=${msg.pid}:time=${msg.time}`;
  if (msg.clear) body += ":clear=1";
  else {
    const argv = msg.argv ?? [];
    if (!argv.length || argv.some((a) => CONTROL.test(a)) || (msg.cwd && CONTROL.test(msg.cwd))) return null;
    body += `:argv=${argv.map(b64).join(",")}`;
    if (msg.cwd) body += `:cwd=${b64(msg.cwd)}`;
  }
  const mac = createHash("sha256").update(`${body}:${token}`).digest("hex");
  const seq = `\x1b]7577;${body}:mac=${mac}\x1b\\`;
  return Buffer.byteLength(seq) > MAX_SEQUENCE ? null : seq;
}

/** The flags to keep, in their order, from Claude's arguments (without argv[0]). @param {string[]} args @returns {string[]} */
export function keptFlags(args) {
  /** @type {string[]} */
  const kept = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (BARE_FLAGS.includes(a)) kept.push(a);
    else if (VALUE_FLAGS.some((f) => a.startsWith(`${f}=`))) kept.push(a);
    else if (VALUE_FLAGS.includes(a) && i + 1 < args.length) kept.push(a, args[++i]);
  }
  return kept;
}

/** @param {string} path @returns {string|null} */
function readOr(path) {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}
/** @param {string} path @returns {string|null} */
function linkOr(path) {
  try { return readlinkSync(path); } catch { return null; }
}

/** @param {string} comm @param {string[]} cmdline */
function isClaude(comm, cmdline) {
  if (comm === "claude") return true;
  if (comm !== "node" && comm !== "bun") return false;
  // Only the script: a prompt or a path later on may say claude too.
  const script = cmdline[1] ?? "";
  return basename(script) === "claude" || script.endsWith("@anthropic-ai/claude-code/cli.js");
}

/**
 * The Claude process at or above `startPid` (the hook's parent), through shells only, with its
 * arguments, terminal and folder.
 * @param {string} procRoot @param {number} startPid
 * @returns {ClaudeProc|null}
 */
export function findClaude(procRoot, startPid) {
  let pid = startPid;
  for (let level = 0; level < MAX_PARENTS && pid > 1; level++) {
    const dir = join(procRoot, String(pid));
    const stat = readOr(join(dir, "stat"));
    if (stat === null) return null;
    const comm = (readOr(join(dir, "comm")) ?? "").trim();
    const cmdline = (readOr(join(dir, "cmdline")) ?? "").split("\0").filter((a, i, all) => a !== "" || i < all.length - 1);
    if (isClaude(comm, cmdline)) {
      const tty = ["0", "1", "2"].map((fd) => linkOr(join(dir, "fd", fd)))
        .find((t) => t !== null && (t.startsWith("/dev/pts/") || t.startsWith("/dev/tty"))) ?? null;
      const cwd = linkOr(join(dir, "cwd"));
      return { pid, cmdline, tty, cwd: cwd?.startsWith("/") ? cwd : null };
    }
    if (!SHELLS.includes(comm)) return null;
    // comm may hold ")": the fields after the last one are state, then ppid.
    pid = Number(stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[1]);
  }
  return null;
}

/** @param {string} home */
function resumeOn(home) {
  try {
    const s = JSON.parse(readFileSync(join(home, ".config/factory/settings.json"), "utf8"));
    return s?.resume === true;
  } catch { return false; }
}

/**
 * The words before `claude` that give a job's agent its temp folder back (src/temp-folder.js of the CLI): the terminal's environment does not
 * survive a reboot, and Claude Code ignores both variables in a project's settings. None for a session that has no such folder.
 * @param {Pick<Deps, "env" | "home">} deps @returns {string[]}
 */
function tempWords({ env, home }) {
  const dir = env.CLAUDE_CODE_TMPDIR ?? "", root = join(home, ".cache/factory/tmp/");
  return dir.startsWith(root) && JOB_TEMP.test(dir.slice(root.length)) ? ["env", `TMPDIR=${dir}`, `CLAUDE_CODE_TMPDIR=${dir}`] : [];
}

/**
 * Writes one report (SessionStart) or clear (SessionEnd after a quit) to Claude's terminal.
 * Returns what it wrote, or null when it wrote nothing.
 * @param {any} event
 * @param {Deps} deps
 * @returns {Written|null}
 */
export function resume(event, deps) {
  try {
    if (deps.platform !== "linux" || !resumeOn(deps.home)) return null;
    const token = deps.env.OSC7577_TOKEN;
    if (!token || !TOKEN.test(token)) return null;
    // pi-code runs these hooks too: pi must never be reported as claude.
    if (deps.codex || event?.agent_id || deps.env.PI_CODE_SUBAGENT || deps.env.PI_CODE_AGENT_HOOKS) return null;
    const start = event?.hook_event_name === "SessionStart";
    const quit = event?.hook_event_name === "SessionEnd" && QUIT_REASONS.includes(event?.reason);
    if (!start && !quit) return null;
    const claude = findClaude(deps.procRoot, deps.startPid);
    if (!claude?.tty) return null;
    const args = claude.cmdline.slice(1);
    // npm Claude wipes its arguments (process.title): then only the event says the mode, agent and model.
    const wiped = args.every((a) => a === "");
    if (args.includes("-p") || args.includes("--print")) return null;
    const time = Math.floor(deps.now / 1000);
    let sequence;
    if (start) {
      const id = event?.session_id;
      if (typeof id !== "string" || !WORD.test(id)) return null;
      const flags = wiped ? EVENT_FLAGS.flatMap(([flag, key]) => typeof event[key] === "string" && WORD.test(event[key]) ? [flag, event[key]] : [])
        : keptFlags(args);
      const argv = ["claude", ...flags, "--resume", id];
      const report = (/** @type {string[]} */ env) => encodeSequence({ pid: claude.pid, time, argv: [...env, ...argv], cwd: claude.cwd }, token);
      sequence = report(tempWords(deps)) ?? report([]);
    } else sequence = encodeSequence({ pid: claude.pid, time, clear: true }, token);
    if (!sequence) return null;
    deps.writeTty(claude.tty, sequence);
    return { tty: claude.tty, sequence };
  } catch { return null; }
}

/** @param {string} path @param {string} text */
function writeTty(path, text) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_NOCTTY | constants.O_NONBLOCK);
  try { writeSync(fd, text); } finally { closeSync(fd); }
}

/**
 * Whether this file is the script node runs. Real paths on both sides: node resolves symlinks in
 * import.meta.url but not in argv[1], and $CLAUDE_PROJECT_DIR may hold one.
 * @param {string|undefined} argv1 @param {string} url
 */
export function isMain(argv1, url) {
  if (!argv1) return false;
  try { return realpathSync(argv1) === realpathSync(fileURLToPath(url)); } catch { return false; }
}

if (isMain(process.argv[1], import.meta.url)) {
  let event = null;
  try { event = JSON.parse(readFileSync(0, "utf8")); } catch { /* unreadable input: do nothing */ }
  resume(event, { platform: process.platform, home: homedir(), env: process.env, procRoot: "/proc", startPid: process.ppid,
    now: Date.now(), writeTty, codex: process.argv[2] === "codex" });
}
