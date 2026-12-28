// @ts-check
// factory log: Claude Code (and pi-code, and Codex with the argument `codex`) runs this on every hook event. When factory/log.on exists in the main
// checkout it appends the event, with job, task and agent, to a JSONL file and copies transcripts.
// It never prints anything and always exits 0: stdout would reach the agent, exit 2 would block it.
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync,
  writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

/** The main checkout: the project dir itself, or for a worktree the part of its gitdir before /.git/. */
/** @param {string} projectDir @returns {string|null} */
function mainRepo(projectDir) {
  const dotGit = join(projectDir, ".git");
  if (!existsSync(dotGit)) return null;
  if (statSync(dotGit).isDirectory()) return projectDir;
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"));
  if (!m) return null;
  // git may write it relative to the worktree (worktree.useRelativePaths).
  const gitdir = resolve(projectDir, m[1]);
  const i = gitdir.lastIndexOf("/.git/");
  return i > 0 ? gitdir.slice(0, i) : null;
}

/** @param {string} path @returns {any} */
function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

// pi: a subagent's tool events carry no agent_id/agent_type, only session_id pi-code-<agent id>, and
// only its SubagentStart (agent_id bg-<id>) names its type. The hook keeps agent id -> type here.
const SUBAGENTS = ".subagents.json";
const PI_SESSION = "pi-code-";

/**
 * One JSON object per line ({"bg-7": "factory-code-reviewer"}), appended: subagents start in parallel,
 * and an append can't lose another hook's entry the way read-modify-write can. Bad lines are skipped.
 * @param {string} dir @returns {Record<string, string>}
 */
function readSubagents(dir) {
  /** @type {Record<string, string>} */
  const map = {};
  let text = "";
  try { text = readFileSync(join(dir, SUBAGENTS), "utf8"); } catch { return map; }
  for (const l of text.split("\n")) {
    let entry;
    try { entry = JSON.parse(l); } catch { continue; }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    for (const [id, type] of Object.entries(entry)) if (typeof type === "string" && type) map[id] = type;
  }
  return map;
}

// pi-code gives every subagent child PI_CODE_SUBAGENT=1 and, when its agent file has a `hooks` object
// (the factory's .pi/agents copies have `hooks: {}`), PI_CODE_AGENT_HOOKS={"agent":…,"id":"fg-…|bg-…",…}.
/**
 * @typedef {object} PiChild
 * @property {string} agent the agent file's name
 * @property {string} [id] the run: fg-<hex> (foreground) or bg-<hex> (background)
 */
/**
 * The child's agent name and run id from PI_CODE_AGENT_HOOKS; null: not set, or nothing usable.
 * @param {NodeJS.ProcessEnv} env @returns {PiChild|null}
 */
function piChildAgent(env) {
  let v;
  try { v = JSON.parse(env.PI_CODE_AGENT_HOOKS ?? ""); } catch { return null; }
  if (!v || typeof v !== "object" || Array.isArray(v) || typeof v.agent !== "string" || !v.agent) return null;
  return { agent: v.agent, id: typeof v.id === "string" && v.id ? v.id : undefined };
}

// pi: a main session's events carry no agent_type either. In the job worktree the lead and a small
// job's developer both work; their hc terminal names (lead-<code><n>, dev-<code><n>-<task>, the code
// missing in jobs started before the codes) tell them apart.
const TERMINAL = ".terminal-";
const HC_TIMEOUT_MS = 1000;

/**
 * The terminal's hc name, asked once per terminal and session and cached in the log dir. A failed
 * lookup is cached too: a missing or hung hc must not slow down every event. The session in the
 * cache guards against a terminal id that hc gives out again later.
 * @param {string} dir @param {string} terminal @param {unknown} session @returns {string|null}
 */
function terminalName(dir, terminal, session) {
  const cache = join(dir, `${TERMINAL}${safe(terminal)}.json`);
  const hit = readJson(cache);
  if (hit && typeof hit === "object" && hit.session === session) return typeof hit.name === "string" ? hit.name : null;
  /** @type {string|null} */ let name = null;
  try {
    const r = spawnSync("hc", ["get", terminal, "--json"],
      { encoding: "utf8", timeout: HC_TIMEOUT_MS, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] });
    const out = r.status === 0 ? JSON.parse(r.stdout) : null;
    if (out && typeof out.name === "string") name = out.name;
  } catch { /* bad output: no name */ }
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Write and rename: a parallel hook never reads half a file.
    const tmp = `${cache}.${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ session, name }), { mode: 0o600 });
    try { renameSync(tmp, cache); } catch {
      try { unlinkSync(tmp); } catch { /* the temp file stays: nothing more to do */ }
    }
  } catch { /* not cached: asked again next time */ }
  return name;
}

/**
 * The agent and task an hc terminal name gives in the job's worktree; null: not this job's lead, developer or reviewer.
 * @param {string} name @param {string} job @returns {Pick<Route, "agent"|"task">|null}
 */
function terminalAgent(name, job) {
  const n = job.split("-")[0];
  // The job number anchors an optional 2-char project code (lead-hm051): codes may hold digits.
  if (new RegExp(`^lead-(?:[a-z0-9]{2})?${n}$`).test(name)) return { agent: "lead", task: null };
  // A codex reviewer of a mixed preset: rev-hm051-code. The architecture review is the architect's.
  const lane = new RegExp(`^rev-(?:[a-z0-9]{2})?${n}-(security|ux|ui|code|architecture|approver|spec)$`).exec(name)?.[1];
  if (lane) return { agent: lane === "architecture" ? "factory-architect" : lane === "approver" ? "factory-approver" : lane === "spec" ? "factory-spec-reviewer" : `factory-${lane}-reviewer`, task: null };
  const task = new RegExp(`^dev-(?:[a-z0-9]{2})?${n}-(.*)$`).exec(name)?.[1] ?? "";
  return /^t\d+(-[a-z0-9]+)*$/.test(task) ? { agent: `developer-${task}`, task } : null;
}

/**
 * @typedef {object} Route
 * @property {string} dir
 * @property {string|null} job
 * @property {string|null} task
 * @property {string} agent
 * @property {string} [subagentId] a pi child's bg-<id>, from its session_id: its transcript is named after it
 * @property {string} [fileId] a pi child's run id from PI_CODE_AGENT_HOOKS: its log and transcript are named after it
 */

/**
 * Where an event goes and whose it is; null: not logged. (No double braces here: the kit renders this file.)
 * @param {string} repo @param {string} projectDir @param {Record<string, any>} input @param {NodeJS.ProcessEnv} env
 * @returns {Route|null}
 */
function route(repo, projectDir, input, env) {
  /** @type {string|null} */ let job = null;
  /** @type {string|null} */ let task = null;
  let dir, folderAgent;
  if (projectDir === repo) {
    // Only the real manager: other sessions in the main checkout are the human's own work.
    const board = readJson(join(repo, "factory/board.json"));
    if (!env.HC_TERMINAL_ID || board?.managerAddress !== env.HC_TERMINAL_ID) return null;
    dir = join(repo, "factory/log/manager");
    folderAgent = "manager";
  } else {
    const name = basename(projectDir);
    const rest = name.startsWith("factory-") ? name.slice("factory-".length) : "";
    /** @type {string[]} */
    let jobs = [];
    try { jobs = readdirSync(join(repo, "factory/jobs")); } catch { /* no jobs yet */ }
    // Job and task ids both have dashes: the longest job folder that matches wins.
    job = jobs.filter((j) => rest === j || rest.startsWith(`${j}-`)).sort((a, b) => b.length - a.length)[0] ?? null;
    // A worktree of no job is the human's own work, like other sessions in the main checkout.
    if (!job) return null;
    task = rest.length > job.length ? rest.slice(job.length + 1) : null;
    dir = join(repo, "factory/jobs", job, "log");
    folderAgent = task ? `developer-${task}` : "lead";
  }
  // Claude's prompt-suggestion and recap forks have an agent_id and an empty agent_type: not logged.
  // A pi background child (bg-<id>) may lack a type too and stays.
  if (input.agent_id && input.agent_type === "" && !String(input.agent_id).startsWith("bg-")) return null;
  if (input.agent_id) return { dir, job, task, agent: input.agent_type || "subagent" };
  if (input.agent_type === "factory-developer") {
    // A small job's developer works in the job worktree: its terminal name gives the task, even
    // before lead.json lists tasks; failing that, the job's only task.
    if (!task && job && env.HC_TERMINAL_ID) {
      const name = terminalName(dir, env.HC_TERMINAL_ID, input.session_id);
      const who = name ? terminalAgent(name, job) : null;
      if (who && who.task) task = who.task;
    }
    if (!task && job) {
      const tasks = Object.keys(readJson(join(repo, "factory/jobs", job, "status/lead.json"))?.tasks ?? {});
      if (tasks.length === 1) task = tasks[0];
    }
    return { dir, job, task, agent: task ? `developer-${task}` : "developer" };
  }
  if (input.agent_type === "factory-lead") return { dir, job, task, agent: "lead" };
  // A pi child names its agent in the env; it shares the lead's terminal, so it never asks hc.
  const envChild = env.PI_CODE_SUBAGENT === "1" && !input.agent_type;
  if (envChild) {
    const child = piChildAgent(env);
    if (child) return { dir, job, task, agent: child.agent, fileId: child.id };
  }
  const piChild = typeof input.session_id === "string" && input.session_id.startsWith(`${PI_SESSION}bg-`);
  if (!input.agent_type && piChild) {
    const subagentId = input.session_id.slice(PI_SESSION.length);
    const type = readSubagents(dir)[subagentId];
    if (type) return { dir, job, task, agent: type, subagentId };
  }
  if (envChild) return { dir, job, task, agent: "subagent" };
  // Only the job worktree: in a task worktree the folder already names the developer.
  if (!input.agent_type && !piChild && job && !task && env.HC_TERMINAL_ID) {
    const name = terminalName(dir, env.HC_TERMINAL_ID, input.session_id);
    const who = name ? terminalAgent(name, job) : null;
    if (who) return { dir, job, ...who };
  }
  return { dir, job, task, agent: input.agent_type || folderAgent };
}

// A subagent tool's result holds the child's whole conversation (many MB): the transcripts keep it.
const MAX_RESPONSE = 32768;
const HEAD = 4096;

/**
 * A tool_response for the log: whole up to MAX_RESPONSE characters of JSON, else a short stand-in.
 * @param {unknown} value @returns {unknown}
 */
function shortResponse(value) {
  const text = JSON.stringify(value);
  if (typeof text !== "string" || text.length <= MAX_RESPONSE) return value;
  return { truncated_by_factory_log: true, chars: text.length, head: text.slice(0, HEAD) };
}

/**
 * The copy gets the source's mode: chmod it to owner-only, whatever the source or the log dir allow.
 * @param {unknown} from @param {string} to
 */
function copy(from, to) {
  try {
    if (typeof from === "string" && statSync(from).isFile()) {
      copyFileSync(from, to);
      chmodSync(to, 0o600);
    }
  } catch { /* gone or unreadable: no copy */ }
}

/**
 * A file name part from hook input: only [A-Za-z0-9._-], so it can't leave the log dir.
 * @param {unknown} part @returns {string}
 */
function safe(part) {
  return String(part).replace(/[^A-Za-z0-9._-]/g, "_");
}

function main() {
  // Codex runs this from the main checkout's .codex/hooks.json with `codex` and no CLAUDE_PROJECT_DIR:
  // its event's cwd is the session's folder (the worktree the agent started in).
  const codex = process.argv[2] === "codex";
  let projectDir = process.env.CLAUDE_PROJECT_DIR;
  /** @type {any} */ let input;
  if (!projectDir && codex) {
    input = JSON.parse(readFileSync(0, "utf8"));
    projectDir = typeof input?.cwd === "string" && input.cwd ? input.cwd : undefined;
  }
  if (!projectDir) return;
  const repo = mainRepo(projectDir);
  if (!repo || !existsSync(join(repo, "factory/log.on"))) return;
  input ??= JSON.parse(readFileSync(0, "utf8"));
  if (!input || typeof input !== "object") return;
  // A fork of a lead's or developer's own session carries that session's agent_type and an agent_id
  // of its own: it belongs in the session's file, not a file of its own (they are never subagents).
  const fork = typeof input.agent_id === "string" && !input.agent_id.startsWith("bg-")
    && (input.agent_type === "factory-lead" || input.agent_type === "factory-developer");
  const where = route(repo, projectDir, fork ? { ...input, agent_id: undefined } : input, process.env);
  if (!where) return;
  const { dir, subagentId, fileId, ...who } = where;
  // The logs hold whatever agents read and print: owner only, like Claude Code's transcripts.
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const base = join(dir, `${safe(who.agent)}-${safe(fileId ?? (fork ? undefined : input.agent_id) ?? input.session_id ?? "unknown")}`);
  const line = { ts: new Date().toISOString(), ...who, terminal: process.env.HC_TERMINAL_ID ?? null, ...input };
  if ("tool_response" in input) line.tool_response = shortResponse(input.tool_response);
  appendFileSync(`${base}.jsonl`, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  const event = input.hook_event_name;
  if (event === "SubagentStart" && typeof input.agent_id === "string" && input.agent_id.startsWith("bg-")
    && typeof input.agent_type === "string" && input.agent_type) {
    try {
      appendFileSync(join(dir, SUBAGENTS), `${JSON.stringify({ [input.agent_id]: input.agent_type })}\n`, { mode: 0o600 });
    } catch { /* without the mapping its events fall back to the folder's agent */ }
  }
  // A pi child's own Stop: its transcript goes where its SubagentStop would put it (T-bg-<id>).
  const transcriptBase = subagentId ? join(dir, `${safe(who.agent)}-${safe(subagentId)}`) : base;
  if (event === "Stop" || event === "SessionEnd") copy(input.transcript_path, `${transcriptBase}.transcript.jsonl`);
  // A fork's transcript is no transcript of the session: never copied over the session's.
  if (event === "SubagentStop" && !fork) {
    // Under pi a child's SubagentStop has its transcript in transcript_path; under Claude that is the lead's.
    const piChild = typeof input.agent_id === "string" && input.agent_id.startsWith("bg-");
    const from = typeof input.agent_transcript_path === "string" ? input.agent_transcript_path
      : piChild ? input.transcript_path : undefined;
    copy(from, `${base}.transcript.jsonl`);
  }
}

try { main(); } catch { /* logging must never get in an agent's way */ }
process.exit(0);
