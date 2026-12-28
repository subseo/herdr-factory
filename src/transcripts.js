// Saves the session agents' transcripts into JOB/log before cleanup ends their terminals. The log
// hook copies a transcript only on Stop/SessionEnd: an agent ended by hc kill (factory merge) keeps
// an older copy, and Codex and pi sessions have no such Stop at all.
// Only session agents (lead, developers: their events have no agent_id). A subagent's events carry the
// parent's transcript_path under Claude, and its SubagentStop already copies its own. A fork's events
// (agent_id) in a session's log are passed over.
// Agents write these logs: a source counts only when its real path lies under a transcript root.
import { chmod, lstat, readdir, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import { copyPlainFile, isPlainFile, readPlainText } from "./files.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

const ROOTS = [".claude/projects", ".codex/sessions", ".pi/agent/sessions"];
const LOG = ".jsonl";
const COPY = ".transcript.jsonl";

/**
 * The session's last event: the last line that parses as a JSON object without an agent_id. A fork of
 * the session (agent_id, same file) has a transcript of its own; null when no such line exists (a
 * subagent's log). @param {string} text
 */
function lastSessionEvent(text) {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const v = JSON.parse(lines[i]);
      if (v && typeof v === "object" && !Array.isArray(v) && !v.agent_id) return /** @type {Record<string, unknown>} */ (v);
    } catch { /* a torn or empty line */ }
  }
  return null;
}

/** An agent-written text in a warning: quoted (no line breaks) and short. @param {string} text */
const shown = (text) => JSON.stringify(text).slice(0, 200);

/** The real paths of the transcript roots that exist (a root may itself be a symlink). @param {string} home */
async function realRoots(home) {
  const roots = await Promise.all(ROOTS.map((r) => realpath(join(home, r)).catch(() => null)));
  return /** @type {string[]} */ (roots.filter(Boolean));
}

/**
 * Why one log's transcript is not saved, or null when it was saved or there is nothing to save.
 * @param {string} logDir @param {string} name @param {string[]} roots @returns {Promise<string|null>}
 */
async function saveOne(logDir, name, roots) {
  const text = await readPlainText(join(logDir, name));
  if (text === null) return "the log is not a plain file (a symlink, hard link or folder)";
  const ev = lastSessionEvent(text);
  // A subagent's log, or a session without a transcript: nothing of a session agent to save.
  if (!ev || typeof ev.transcript_path !== "string" || !ev.transcript_path) return null;
  const from = ev.transcript_path;
  if (!isAbsolute(from)) return `${shown(from)} is not an absolute path`;
  const real = await realpath(from).catch(() => null);
  if (!real) return `${shown(from)} is missing`;
  if (!roots.some((r) => real.startsWith(r + sep))) return `${shown(from)} is not under ~/${ROOTS.join(", ~/")}`;
  const st = await lstat(real);
  if (!isPlainFile(st)) return `${shown(from)} is not a plain file (a hard link or not a file)`;
  const to = join(logDir, name.slice(0, -LOG.length) + COPY);
  const old = await lstat(to).catch(() => null);
  if (old && st.size === old.size) return null; // the hook's last copy is current
  if (old && st.size < old.size) return `${shown(from)} is smaller than the saved copy`;
  await rm(to, { force: true });
  if (!(await copyPlainFile(real, to))) return `${shown(from)} changed while it was copied`;
  await chmod(to, 0o600);
  return null;
}

/**
 * Copies each session agent's transcript (the transcript_path of the last event in its
 * `<agent>-<id>.jsonl`) to `<agent>-<id>.transcript.jsonl` when it is larger than the copy there.
 * Never throws: what could not be saved comes back as warnings.
 * @param {Ctx} ctx @param {string} logDir JOB/log @returns {Promise<string[]>}
 */
export async function saveTranscripts(ctx, logDir) {
  const dir = await lstat(logDir).catch(() => null);
  if (!dir) return [];
  if (!dir.isDirectory()) return [`transcripts not saved: ${logDir} is not a folder (a symlink or file)`];
  /** @type {string[]} */
  const warnings = [];
  let names;
  try { names = await readdir(logDir); } catch (e) { return [`transcripts not saved: ${/** @type {Error} */ (e).message}`]; }
  const roots = await realRoots(ctx.home);
  for (const name of names.sort()) {
    if (!name.endsWith(LOG) || name.endsWith(COPY) || name.startsWith(".")) continue;
    let why;
    try { why = await saveOne(logDir, name, roots); } catch (e) { why = /** @type {Error} */ (e).message; }
    if (why) warnings.push(`transcript of ${shown(name)} not saved: ${why}`);
  }
  return warnings;
}
