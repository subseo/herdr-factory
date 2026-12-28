// The factory's entries in .codex/hooks.json of the main checkout, merged into what is there. Codex
// loads project hooks only from the main checkout (never from a linked worktree), so this file guards
// every codex agent of the repo. Each entry runs the main checkout's copy of a kit script (found
// through git's common dir, also from a linked worktree), with `codex` as its argument so the script
// knows the event shape. Not the worktree's copy: Codex runs hooks outside its sandbox, and an agent
// may write its own worktree, so a script it edited there would run unsandboxed. Agents can't write
// the main checkout (only factory/).

/** @param {string} script a file in .claude/hooks/ @returns {string} */
export const codexHookCommand = (script) =>
  `node "$(git rev-parse --path-format=absolute --git-common-dir)/../.claude/hooks/${script}" codex`;

/** The log script runs on these Codex events (Codex has no PostToolUseFailure or Notification). */
export const CODEX_LOG_EVENTS = ["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop", "SubagentStart", "SubagentStop", "SessionEnd"];

/** Our entries: [event, script, matcher]. Codex edits files with apply_patch, never Write or Edit. */
/** @type {[string, string, string|undefined][]} */
const OURS = [
  ["PreToolUse", "factory-no-push.mjs", "^Bash$"],
  ["PreToolUse", "factory-board-guard.mjs", "^apply_patch$"],
  // The manager's recon and capability planner stay read-only; the script acts only on their agent_type.
  ["PreToolUse", "factory-read-only.mjs", "^(Bash|apply_patch)$"],
  ...CODEX_LOG_EVENTS.map((e) => /** @type {[string, string, undefined]} */ ([e, "factory-log.mjs", undefined])),
];
const COMMANDS = new Set(OURS.map(([, script]) => codexHookCommand(script)));

/** any: a matcher group of the user's file, any shape. @param {string} command @returns {(group: any) => boolean} */
const runs = (command) => (group) => Array.isArray(group?.hooks) && group.hooks.some((/** @type {any} */ h) => h?.command === command);

/**
 * Our entries once per event, after whatever is there; the user's entries and other fields stay.
 * any: the user's JSON. @param {Record<string, any>} existing @returns {Record<string, any>}
 */
export function mergeCodexHooks(existing) {
  /** @type {Record<string, any[]>} */
  const hooks = { ...existing.hooks };
  for (const [event, script, matcher] of OURS) {
    const command = codexHookCommand(script);
    const have = Array.isArray(hooks[event]) ? hooks[event] : [];
    if (!have.some(runs(command)))
      hooks[event] = [...have, { ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command, timeout: 10 }] }];
  }
  return { ...existing, hooks };
}

/**
 * Our entries the file lacks, as "<event> <script>". any: the parsed file. @param {Record<string, any>} file @returns {string[]}
 */
export function codexHookGaps(file) {
  return OURS.filter(([event, script]) => !(Array.isArray(file?.hooks?.[event]) && file.hooks[event].some(runs(codexHookCommand(script)))))
    .map(([event, script]) => `${event} ${script}`);
}

/**
 * Every command in the file that is not ours, once each. Codex runs them in codex jobs without its
 * hook trust check (the factory starts agents with --dangerously-bypass-hook-trust).
 * any: the parsed file. @param {Record<string, any>} file @returns {string[]}
 */
export function foreignCodexHooks(file) {
  const groups = Object.values(file?.hooks ?? {}).flatMap((g) => (Array.isArray(g) ? g : []));
  const commands = groups.flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks : [])).map((h) => h?.command)
    .filter((c) => typeof c === "string" && !COMMANDS.has(c));
  return [...new Set(/** @type {string[]} */ (commands))];
}
