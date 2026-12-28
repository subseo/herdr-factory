// The factory's entries in .claude/settings.json and settings.local.json, merged into what is there.
// defaultMode stays as it is: terminal agents get auto mode from their start command.

export const FACTORY_ALLOW = ["Bash(factory *)", "Bash(hc *)", "Bash(herdr-app do *)", "Bash(herdr-app ls *)",
  "Bash(herdr-app status)", "Bash(git *)", "Bash(openssl rand *)"];
export const FACTORY_DENY = ["Bash(git push *)", "Bash(git push)"];

/** factory log: the hook script runs on these events and checks factory/log.on itself. */
export const LOG_HOOK_COMMAND = 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/factory-log.mjs"';
export const LOG_EVENTS = ["SessionStart", "UserPromptSubmit", "PostToolUse", "PostToolUseFailure", "Notification",
  "Stop", "SubagentStart", "SubagentStop", "SessionEnd"];

/** Resume after a reboot: the script checks `resume` in the user settings itself, so it is installed either way. */
export const RESUME_HOOK_COMMAND = 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/factory-resume.mjs"';
export const RESUME_EVENTS = ["SessionStart", "SessionEnd"];

/** Tells the manager's own session after /clear that it is the manager; the script checks the board itself. */
export const MANAGER_HINT_HOOK_COMMAND = 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/factory-manager-hint.mjs"';

/** No push for both harnesses: pi has no permission rules, but pi-code runs PreToolUse hooks. */
export const NO_PUSH_HOOK_COMMAND = 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/factory-no-push.mjs"';
/** Board guard, same reason: agents' Write/Edit on factory/board.json is denied (worktree sessions, subagents). */
export const BOARD_GUARD_HOOK_COMMAND = 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/factory-board-guard.mjs"';

/** any: a hook entry of the user's settings.json, any shape. @param {string} command @returns {(entry: any) => boolean} */
const runs = (command) => (entry) => Array.isArray(entry?.hooks) && entry.hooks.some((/** @type {any} */ h) => h?.command === command);
const isLogEntry = runs(LOG_HOOK_COMMAND);
const isNoPushEntry = runs(NO_PUSH_HOOK_COMMAND);
const isBoardGuardEntry = runs(BOARD_GUARD_HOOK_COMMAND);
const isResumeEntry = runs(RESUME_HOOK_COMMAND);
const isManagerHintEntry = runs(MANAGER_HINT_HOOK_COMMAND);

/** @param {Record<string, any>} settings */
export const hasLogHooks = (settings) => LOG_EVENTS.every((e) => (settings?.hooks?.[e] ?? []).some(isLogEntry));
/** @param {Record<string, any>} settings */
export const hasResumeHooks = (settings) => RESUME_EVENTS.every((e) => (settings?.hooks?.[e] ?? []).some(isResumeEntry));
/** @param {Record<string, any>} settings */
export const hasManagerHintHook = (settings) => (settings?.hooks?.SessionStart ?? []).some(isManagerHintEntry);
/** @param {Record<string, any>} settings */
export const hasNoPushHook = (settings) => (settings?.hooks?.PreToolUse ?? []).some(isNoPushEntry);
/** @param {Record<string, any>} settings */
export const hasBoardGuardHook = (settings) => (settings?.hooks?.PreToolUse ?? []).some(isBoardGuardEntry);

/** Our entries once per event, after whatever is there; entries of the user or plugins stay as they are. */
/** @param {Record<string, any>|undefined} hooks */
function mergeHooks(hooks) {
  const out = { ...hooks };
  /** @param {string} event @param {(entry: any) => boolean} ours @param {Record<string, any>} entry */
  const add = (event, ours, entry) => {
    const have = Array.isArray(out[event]) ? out[event] : [];
    if (!have.some(ours)) out[event] = [...have, entry];
  };
  for (const e of LOG_EVENTS) add(e, isLogEntry, { hooks: [{ type: "command", command: LOG_HOOK_COMMAND, timeout: 10 }] });
  add("SessionStart", isManagerHintEntry, { matcher: "startup|resume|clear",
    hooks: [{ type: "command", command: MANAGER_HINT_HOOK_COMMAND, timeout: 10 }] });
  for (const e of RESUME_EVENTS) add(e, isResumeEntry, { hooks: [{ type: "command", command: RESUME_HOOK_COMMAND, timeout: 10 }] });
  add("PreToolUse", isNoPushEntry, { matcher: "Bash", hooks: [{ type: "command", command: NO_PUSH_HOOK_COMMAND, timeout: 10 }] });
  add("PreToolUse", isBoardGuardEntry, { matcher: "Write|Edit|MultiEdit|NotebookEdit",
    hooks: [{ type: "command", command: BOARD_GUARD_HOOK_COMMAND, timeout: 10 }] });
  return out;
}

/** @param {string[]|undefined} have @param {string[]} add */
const union = (have, add) => [...(have ?? []), ...add.filter((x) => !(have ?? []).includes(x))];

/** The main checkout and the folder of its worktrees. @typedef {{repo: string, wtBase: string, home?: string}} Places */

/** What an agent works in outside its own folder. @param {Places} places */
const agentDirs = ({ repo, wtBase }) => [`${repo}/factory`, wtBase];

/** The agentDirs these settings do not name. "~/x" and "/home/u/x" are the same folder. @param {Record<string, any>} settings @param {Places} places */
export function missingDirs(settings, places) {
  const full = (/** @type {string} */ d) => places.home ? d.replace(/^~(?=\/|$)/, places.home) : d;
  const have = settings?.permissions?.additionalDirectories;
  return agentDirs(places).filter((d) => !(Array.isArray(have) && have.some((x) => typeof x === "string" && full(x) === full(d))));
}

/** The committed .claude/settings.json. Until 0.43.0 it named the agentDirs too: they go. @param {Record<string, any>} existing @param {Places} places @returns {Record<string, any>} */
export function mergeSettings(existing, places) {
  const { additionalDirectories = [], ...p } = existing.permissions ?? {};
  const dirs = additionalDirectories.filter((/** @type {string} */ d) => !agentDirs(places).includes(d));
  return { ...existing, hooks: mergeHooks(existing.hooks), permissions: { ...p,
    allow: union(p.allow, FACTORY_ALLOW),
    deny: union(p.deny, FACTORY_DENY),
    ...(dirs.length ? { additionalDirectories: dirs } : {}) } };
}

/**
 * The main checkout's .claude/settings.local.json, which git ignores: paths of this machine. Claude Code reads this one file in every
 * worktree of the repo too (checked with 2.1.358), so it covers every agent, also one herdr brings back.
 * @param {Record<string, any>} existing @param {Places} places @returns {Record<string, any>}
 */
export function mergeLocalSettings(existing, places) {
  const p = existing.permissions ?? {};
  return { ...existing, permissions: { ...p, additionalDirectories: [...(p.additionalDirectories ?? []), ...missingDirs(existing, places)] } };
}

/** The committed settings without the band's entries, which until 0.43.0 stood there with a path of one machine: this one's or another's. @param {Record<string, any>} settings */
export function withoutBand(settings) {
  const out = { ...settings };
  for (const [key, ours] of /** @type {const} */ ([["extraKnownMarketplaces", /^factory-[a-z0-9-]+-[0-9a-f]{6}$/], ["enabledPlugins", /^factory-band@factory-[a-z0-9-]+-[0-9a-f]{6}$/]])) {
    if (!out[key]) continue;
    const rest = Object.entries(out[key]).filter(([name]) => !ours.test(name));
    if (rest.length) out[key] = Object.fromEntries(rest);
    else delete out[key];
  }
  return out;
}
