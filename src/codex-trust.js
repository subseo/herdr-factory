// Codex's project trust in ~/.codex/config.toml: Codex reads a project's .codex/ (role files, hooks)
// only when its main checkout is trusted, also for a session in a linked worktree, and its TUI asks
// otherwise (a dialog no agent answers). The factory only appends one `[projects."<repo>"]` table:
// Codex and the Codex app rewrite the rest of the file themselves, and a duplicate table would make
// the whole file invalid for every Codex session. Entries are never changed or removed.
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { FactoryError, sandboxDenied } from "./errors.js";
import { readText } from "./files.js";
import { withLock } from "./lock.js";
import { tomlString } from "./toml.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

export const CODEX_TRUST_SHOWN = "~/.codex/config.toml";
/** @param {Ctx} ctx */
export const codexConfigPath = (ctx) => join(ctx.home, ".codex/config.toml");

// A `[projects."<path>"]` or `[projects.'<path>']` header, optionally with a comment after it.
const HEADER = /^\[\s*projects\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*\]\s*(?:#.*)?$/;
const TRUST_LEVEL = /^trust_level\s*=\s*(?:"([^"\\]*)"|'([^']*)')\s*(?:#.*)?$/;

/** The path in a header key; null when it can't be decoded. @param {string} key @returns {string|null} */
function decodeKey(key) {
  if (key.startsWith("'")) return key.slice(1, -1);
  try { return JSON.parse(key); } catch { return null; }
}

/**
 * What the file says about `repo`: "trusted", "missing" (not named), the trust level it names
 * otherwise, or "unreadable" (the path appears in a form this reader does not follow, e.g. a dotted
 * key, or its table has no trust_level line).
 * @param {string} text @param {string} repo @returns {string}
 */
function trustIn(text, repo) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  for (const [i, line] of lines.entries()) {
    const m = HEADER.exec(line);
    if (!m || decodeKey(m[1]) !== repo) continue;
    for (const next of lines.slice(i + 1)) {
      if (next.startsWith("[")) break;
      const t = TRUST_LEVEL.exec(next);
      if (t) return t[1] ?? t[2];
    }
    return "unreadable";
  }
  // Only the whole path as a quoted key counts as named: a sibling (`<repo>-old`) or a subfolder is
  // another project. A root `projects = {…}` inline table can't take an appended [projects."…"] table.
  const named = [tomlString(repo), `'${repo}'`].some((p) => text.includes(p)) || /^\s*projects\s*=/m.test(text);
  return named ? "unreadable" : "missing";
}

/**
 * What ~/.codex/config.toml says about `repo` (see trustIn); "missing" without the file. Only reads.
 * @param {Ctx} ctx @param {string} repo @returns {Promise<string>}
 */
export async function codexTrust(ctx, repo) {
  const text = await readText(codexConfigPath(ctx));
  return text === null ? "missing" : trustIn(text, repo);
}

/**
 * Makes sure ~/.codex/config.toml trusts `repo` (the main checkout): appends its table when the file
 * does not name it, with the file's own line ends. Another trust level: exit 3, the user's decision
 * stays. Named in a form the factory can't read: exit 1. Read-check-write under a lock, so parallel
 * starts add one table.
 * @param {Ctx} ctx @param {string} repo an absolute path @returns {Promise<boolean>} appended
 */
export async function trustCodexProject(ctx, repo) {
  const path = codexConfigPath(ctx);
  /** @param {string} state */
  const check = (state) => {
    if (state === "unreadable")
      throw new FactoryError(`${CODEX_TRUST_SHOWN} names ${repo} or its projects in a form the factory does not read: write it as a [projects."…"] table with trust_level = "trusted", then run this again`, 1);
    if (state !== "missing")
      throw new FactoryError(`${CODEX_TRUST_SHOWN} says ${state} for ${repo}: the factory does not change your decision; trust the project in codex or use a claude preset`, 3);
  };
  // The common case reads only: no lock, no write (both fail in the sandbox).
  const first = trustIn((await readText(path)) ?? "", repo);
  if (first === "trusted") return false;
  check(first);
  const lock = join(ctx.home, ".cache/factory/locks/codex-trust.lock");
  try {
    return await withLock(lock, async () => {
      const text = (await readText(path)) ?? "";
      const state = trustIn(text, repo);
      if (state === "trusted") return false;
      check(state);
      const eol = text.includes("\r\n") ? "\r\n" : "\n";
      const table = `[projects.${tomlString(repo)}]${eol}trust_level = "trusted"${eol}`;
      const gap = text === "" ? "" : `${text.endsWith("\n") ? "" : eol}${eol}`;
      // A real append: the file keeps its mode (0600, it may hold MCP secrets) and a symlinked config
      // stays a symlink; a new file is private like the one Codex writes.
      await mkdir(join(ctx.home, ".codex"), { recursive: true, mode: 0o700 });
      await appendFile(path, `${gap}${table}`, { mode: 0o600 });
      return true;
    }, `${CODEX_TRUST_SHOWN} is locked by another factory command (${lock})`);
  } catch (e) {
    throw sandboxDenied(e, path) ?? e;
  }
}

/**
 * The codex checks of a job or task start, before any slot or worktree change: a blocker message
 * (src/harness.js codexBlocker) refuses with exit 3, then the main checkout is trusted.
 * @param {Ctx} ctx @param {string} repo @param {string|null} blocker
 */
export async function codexTrustCheck(ctx, repo, blocker) {
  if (blocker) throw new FactoryError(blocker, 3);
  await trustCodexProject(ctx, repo);
}
