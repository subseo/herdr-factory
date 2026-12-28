// Starting a terminal agent (lead, developer) of a job: the argv after `--` of `hc run`, built from
// the job's preset. claude: the kit's agent with the preset's or its own model and effort. pi: the agent file's body as the system prompt,
// the preset's model, pi's trust for the exact worktree, and for the lead the `.pi/agents` copies
// that give its subagents the preset's models and an empty `hooks` entry (so pi-code tells each
// child its agent name, for the factory log). codex: a git-ignored `.codex/` in the worktree (the
// subagent roles with the preset's models, CLAUDE.md as project doc, the full environment for shell
// commands) and the body as developer instructions; so do the roles in a claude preset's codex block. Everything stays one argv element: no shell.
// Also the manager's codex files and argv for `factory manager start` (its subagents' roles and the
// rules in the main checkout).
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { CLAUDE_EFFORTS } from "./config.js";
import { FactoryError } from "./errors.js";
import { exists, isRegularFile, readText, writeTextAtomic } from "./files.js";
import { trustDir } from "./pi-trust.js";
import { codexRole, MANAGER_ROLES, managerModel, OPTIONAL_ROLES, ROLES } from "./presets.js";
import { git } from "./repo.js";
import { agentTempEnv, tempEnv } from "./temp-folder.js";
import { tomlString } from "./toml.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./presets.js").Preset} Preset */
/** @typedef {import("./presets.js").Role} Role */
/** @typedef {import("./presets.js").ManagerRole} ManagerRole */
/** @typedef {import("./presets.js").CodexRole} CodexRole */

/** The folder of the copies, relative to the worktree. */
const COPIES = ".pi/agents";

/**
 * A second system prompt text for every pi agent. pi-code asks "Run project-local agents?" before
 * each call of a project agent, also in a trusted folder, unless the call passes
 * `confirmProjectAgents: false`; in a terminal agent that dialog blocks the job.
 */
const SUBAGENT_NOTE = "When you call the subagent tool, always pass confirmProjectAgents: false: the factory approved this worktree in "
  + "~/.pi/agent/trust.json. Without it pi-code asks \"Run project-local agents?\" before every call and blocks you.";

/**
 * The pi lead's addition to SUBAGENT_NOTE: reviewers in the background, so an hc message (a rework)
 * reaches it during a review round instead of after one long foreground call.
 */
const LEAD_NOTE = "Start reviewers in the background: in one message, call the subagent tool once per reviewer with background: true "
  + "(background works only for a single agent, not with tasks). Each result arrives as a message when it is done, so an hc message, "
  + "such as a rework, still reaches you during the round.";

/** A line without its CR: an agent file saved with CRLF line ends still has its frontmatter. @param {string} line */
const bare = (line) => line.replace(/\r$/, "");

/** The index of the `---` that closes the frontmatter, -1 when there is none. @param {string[]} lines */
const closeOf = (lines) => bare(lines[0]) === "---" ? lines.findIndex((l, i) => i > 0 && bare(l) === "---") : -1;

/**
 * An agent file split at its frontmatter: `lines` of the whole file and the index of the closing
 * `---`. Missing file or no frontmatter: exit 1 (the kit is not installed in this worktree).
 * @param {string} worktree @param {Role|ManagerRole|CodexRole} role @returns {Promise<{lines: string[], close: number}>}
 */
async function readAgent(worktree, role) {
  // The architecture review is the architect's agent file on a model of its own.
  const path = join(worktree, ".claude/agents", `factory-${role === "architecture-reviewer" ? "architect" : role}.md`);
  const text = await readText(path);
  if (text === null) throw new FactoryError(`${path} is missing: run factory update`, 1);
  const lines = text.split("\n");
  const close = closeOf(lines);
  if (close < 0) throw new FactoryError(`${path} has no frontmatter: run factory update`, 1);
  return { lines, close };
}

/**
 * The `effort:` level in the frontmatter of the worktree's agent file. Claude Code (2.1.354) uses that
 * line for subagents but ignores it for an `--agent` session, so the lead and developer need it as a
 * flag. Null (no file, no line, not a known level) means no flag: a start never fails because of it.
 * @param {string} worktree @param {Role} role @returns {Promise<import("./config.js").ClaudeEffort|null>}
 */
async function claudeEffort(worktree, role) {
  const path = join(worktree, ".claude/agents", `factory-${role}.md`);
  const lines = ((await isRegularFile(path) ? await readText(path) : null) ?? "").split("\n");
  const line = lines.slice(1, Math.max(closeOf(lines), 1)).find((l) => l.startsWith("effort:"));
  const level = line?.slice("effort:".length).trim();
  return CLAUDE_EFFORTS.find((e) => e === level) ?? null;
}

/** The frontmatter keys claudeAgents carries over; any other key (hooks, disallowedTools) would be lost. */
const AGENT_KEYS = ["name", "description", "tools", "model", "effort"];

/** `roles` without the optional ones whose agent file the worktree lacks (a job branch from an older kit). @param {string} worktree @param {Role[]} roles */
async function rolesIn(worktree, roles) {
  const there = await Promise.all(roles.map(async (r) => !OPTIONAL_ROLES.includes(r) || await exists(join(worktree, ".claude/agents", `factory-${r}.md`))));
  return roles.filter((_, i) => there[i]);
}

/** Does the preset name models or efforts for the lead's subagents, so that a lead needs `--agents`? @param {Preset} preset */
export const namesSubagents = (preset) => preset.harness === "claude"
  && ROLES.some((r) => r !== "lead" && r !== "developer" && (preset.own?.models[r] || preset.own?.effort[r]));

/**
 * The value of `--agents` for a claude lead: the subagents whose model or effort the preset names, else
 * null. Claude Code (2.1.354) prefers such an agent over the .claude/agents file of the same name, so it
 * must hold the whole file: description, prompt, tools, and model and effort where the preset names none.
 * A frontmatter it cannot carry over is exit 1: a guard hook would be gone without a word.
 * @param {string} worktree @param {Preset} preset @returns {Promise<string|null>}
 */
async function claudeAgents(worktree, preset) {
  const { models = {}, effort = {} } = preset.own ?? {};
  /** @type {Record<string, object>} */
  const agents = {};
  for (const role of await rolesIn(worktree, ROLES)) {
    if (role === "lead" || role === "developer" || !(models[role] || effort[role])) continue;
    const agent = await readAgent(worktree, role);
    /** @type {Record<string, string>} */
    const head = {};
    for (const line of agent.lines.slice(1, agent.close).map(bare)) {
      if (!line.trim() || line.startsWith("#")) continue;
      const [, key, value] = /^([\w-]+):(.*)$/.exec(line) ?? [];
      if (!key || !AGENT_KEYS.includes(key))
        throw new FactoryError(`${join(worktree, ".claude/agents", `factory-${role}.md`)} has "${key ?? line.trim()}" in its frontmatter, `
          + `which the preset "${preset.name}" would drop: take it out of the file (factory update --force restores the kit's file) or use a preset that does not name ${role}`, 1);
      head[key] = value.trim();
    }
    const model = models[role] ?? head.model;
    const level = effort[role] ?? CLAUDE_EFFORTS.find((e) => e === head.effort);
    agents[`factory-${role}`] = {
      description: descriptionOf(agent, role), prompt: bodyOf(agent),
      // Commas inside a rule such as Bash(git a, b) do not split.
      ...(head.tools ? { tools: head.tools.split(/,(?![^(]*\))/).map((t) => t.trim()).filter(Boolean) } : {}),
      ...(model ? { model } : {}), ...(level ? { effort: level } : {}),
    };
  }
  return Object.keys(agents).length ? JSON.stringify(agents) : null;
}

/** The text after the frontmatter with LF line ends, trimmed. @param {{lines: string[], close: number}} agent */
const bodyOf = ({ lines, close }) => lines.slice(close + 1).map(bare).join("\n").trim();

/**
 * The text of a `.pi/agents` copy: the agent file with its frontmatter `model:` line set to `model`
 * (no such line: one is added before the closing `---`), without its `effort:` line (that level is meant
 * for the Claude model, not the preset's) and, unless a frontmatter line starts with
 * `hooks:`, a `hooks: {}` line added before the closing `---`. pi-code 1.10.3 passes a child its
 * agent name (PI_CODE_AGENT_HOOKS) only when the agent file has a `hooks` object; an empty one adds
 * no hook, and factory-log.mjs logs the child's events under that name. The body is not touched,
 * also where it has a `model:`, `effort:` or `hooks:` line, and a CRLF file keeps its line ends.
 * @param {{lines: string[], close: number}} agent @param {string} model
 */
function copyText({ lines, close }, model) {
  const head = lines.slice(1, close).filter((l) => !l.startsWith("effort:"));
  const cr = lines[0].endsWith("\r") ? "\r" : "";
  const line = `model: ${model}${cr}`;
  const found = head.some((l) => l.startsWith("model:"));
  const next = found ? head.map((l) => (l.startsWith("model:") ? line : l)) : [...head, line];
  if (!head.some((l) => l.startsWith("hooks:"))) next.push(`hooks: {}${cr}`);
  return [lines[0], ...next, ...lines.slice(close)].join("\n");
}

/** @param {string} path */
const isSymlink = (path) => lstat(path).then((s) => s.isSymbolicLink(), () => false);

/**
 * Writes `<worktree>/.pi/agents/factory-<role>.md` for the 9 roles with the preset's models and
 * `hooks: {}` (see copyText), and a `.gitignore` there that covers exactly these files and itself:
 * no tracked file and not the shared info/exclude change, and `git status` stays clean. Refuses a
 * symlinked folder (the copies would land outside the worktree) and a tracked target (the factory
 * never overwrites repo files). Every source is read first, so a missing one writes nothing.
 * @param {Ctx} ctx @param {Preset} preset @param {string} worktree
 */
async function writeCopies(ctx, preset, worktree) {
  const roles = await rolesIn(worktree, ROLES);
  const sources = await Promise.all(roles.map((r) => readAgent(worktree, r)));
  for (const dir of [".pi", COPIES]) {
    const path = join(worktree, dir);
    if (await isSymlink(path))
      throw new FactoryError(`${path} is a symlink: the factory writes agent copies only into a real .pi/agents folder in the worktree`, 3);
  }
  const names = [".gitignore", ...roles.map((r) => `factory-${r}.md`)];
  const rels = names.map((n) => `${COPIES}/${n}`);
  const tracked = new Set((await git(ctx, ["ls-files", "-z", "--", ...rels], worktree)).split("\0").filter(Boolean));
  const hit = rels.find((r) => tracked.has(r));
  if (hit) throw new FactoryError(`${hit} is tracked by git: the factory won't overwrite it; remove it from the repo or use a claude preset`, 3);
  // tmp + rename: a symlinked copy file is replaced, never written through.
  await writeTextAtomic(join(worktree, COPIES, ".gitignore"),
    `# Written by the factory for pi: the agents with this job's preset models. Not part of the repo.\n${names.map((n) => `/${n}`).join("\n")}\n`);
  for (const [i, role] of roles.entries())
    await writeTextAtomic(join(worktree, COPIES, `factory-${role}.md`), copyText(sources[i], preset.models[role]));
}

/** codex: the approval mode, one place so the fallback (--dangerously-bypass-approvals-and-sandbox) is one line. */
export const CODEX_APPROVAL = "--approve-for-me";
/** Near the usage limit Codex asks "Switch to <small model>?" with yes preselected: the Enter of the next
 *  hc send would confirm it and the message would be lost. */
export const CODEX_NO_NUDGE = ["-c", "notice.hide_rate_limit_model_nudge=true"];

/** codex: the roles a lead spawns as subagents; each gets a role file. @type {Role[]} */
export const CODEX_ROLES = ROLES.filter((r) => r !== "lead" && r !== "developer");

/**
 * Every codex agent's addition to its instructions: in the workspace-write sandbox a commit in a
 * linked worktree (its index lives in the main .git) and hc are denied until rerun with escalation,
 * which --approve-for-me reviews without asking a human.
 */
export const CODEX_NOTE = "In the sandbox these commands always need escalated permissions: start them escalated at once: "
  + "git commit, git merge, git rebase, every factory command, pnpm install and a component's setup, and hc "
  + "(but run hc wait and hc ls as a command of their own, not inside a script: they need no escalation). "
  + "Any other command the sandbox denies: rerun it escalated. "
  + "An output over about 40,000 characters loses its middle: where a factory file says \"with Read, to the end\", "
  + "read the file in parts with sed -n, each part in a call of its own.";

/**
 * The codex lead's addition: how a factory subagent is started and waited for. Codex (0.179.0) queues a
 * finished subagent's result but starts no turn for it, unlike Claude Code: a lead that ended its turn
 * stays idle until someone writes to it (runs of 2026-12-22: up to 76 minutes).
 */
export const CODEX_LEAD_NOTE = "Start a factory subagent with spawn_agent, agent_type set to its agent name (e.g. factory-code-reviewer) and fork_turns: \"none\"; "
  + "its message names REPO, JOB, the worktree, the job id, the round and the lanes. "
  + "Start round-1 reviewers, the architecture review and the approver new, never as a followup_task to the agent that wrote the plan or the code; "
  + "a round-2 re-check of a lane may reuse that lane's reviewer. "
  + "Start all picked reviewers in one turn. "
  + "After every start (spec-writer, architect, reviewers, approver) call wait_agent with timeout_ms: 600000 in the same turn, again and again "
  + "until each one has sent its final answer: a subagent that finishes later does not wake you. Never end your turn while one still runs. "
  + "This goes before the agent file's \"end your turn\" for missing review files. An hc message ends the wait early: handle it, then wait again.";

/** The `description:` value of an agent file's frontmatter, YAML quotes taken off. @param {{lines: string[], close: number}} agent @param {Role|ManagerRole} role */
function descriptionOf({ lines, close }, role) {
  const line = lines.slice(1, close).map(bare).find((l) => l.startsWith("description:"));
  const value = line?.slice("description:".length).trim() ?? "";
  const unquoted = /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value;
  return unquoted || `factory-${role}`;
}

/** The first line of every codex file the factory writes; a file without it is not the factory's. */
export const CODEX_HEADER = "# Written by herdr-factory for codex. Not part of the repo.\n";

/** The rule that keeps `git push` with the human, in both rules files (the no-push hook is the other guard). */
const NO_PUSH_RULE = 'prefix_rule(pattern=["git", "push"], decision="forbidden", justification="Only the human pushes: report to the manager instead.")\n';

/**
 * A job or task worktree's rules: commands that run outside Codex's sandbox without a question. Only
 * `hc wait` and `hc ls`, which start nothing and send nothing. Not `hc run` (any command in its own
 * terminal) or `hc send` (types into any terminal, a shell too). No factory command: most run git in a
 * worktree, and git runs what its config names (core.fsmonitor), so an agent that points a worktree's
 * `.git` at its own repo would run a program unsandboxed (security review 2026-12-20). The rest goes
 * through escalation and Codex's automatic reviewer (CODEX_NOTE).
 */
export const WORKTREE_RULES = CODEX_HEADER
  + 'prefix_rule(pattern=["hc", ["wait", "ls"]], decision="allow")\n'
  + NO_PUSH_RULE;

/**
 * The manager's rules (main checkout): its factory, hc and herdr-app commands run without a question,
 * as Claude's allow list `Bash(factory *)` lets them. The manager is the human's session.
 */
export const MANAGER_RULES = CODEX_HEADER
  + 'prefix_rule(pattern=["factory"], decision="allow")\n'
  + 'prefix_rule(pattern=["hc"], decision="allow")\n'
  + 'prefix_rule(pattern=["herdr-app", ["do", "ls", "status"]], decision="allow")\n'
  + NO_PUSH_RULE;

/** The manager's subagents as codex roles (the manager itself is the session). */
export const MANAGER_CODEX_ROLES = /** @type {Exclude<ManagerRole, "manager">[]} */ (MANAGER_ROLES.filter((r) => r !== "manager"));

/** The folders the factory writes codex files into: each must be a real folder, also on the branch. */
const CODEX_DIRS = [".codex", ".codex/agents", ".codex/rules"];

/**
 * The paths a codex start writes, relative to the checkout: .gitignore, config, rules, the role files.
 * @param {string[]} roles @returns {string[]}
 */
const codexTargets = (roles = CODEX_ROLES) =>
  [".codex/.gitignore", ".codex/config.toml", ".codex/rules/factory.rules", ...roles.map((r) => `.codex/agents/factory-${r}.toml`)];

/** @param {string} rel @param {string} where */
const trackedMessage = (rel, where) =>
  `${rel} is tracked ${where}: the factory writes its own .codex files for a codex job; remove it from the repo or use a claude preset`;

/**
 * The refusal for a codex start when `ref`'s tree tracks a file the start would write, else null.
 * Called before a slot or worktree is touched.
 * @param {Ctx} ctx @param {string} cwd a checkout of the repo @param {string} ref @returns {Promise<string|null>}
 */
export async function codexBlocker(ctx, cwd, ref) {
  // A tracked codex folder that is no folder (a symlink): writeCodexFiles would refuse it too, but only
  // after the slot and the worktree.
  for (const dir of CODEX_DIRS) {
    // ls-tree lists a folder's children; only an entry named exactly `dir` is the path itself.
    const lines = (await git(ctx, ["ls-tree", "-z", ref, "--", dir], cwd)).split("\0").filter(Boolean);
    const meta = lines.map((l) => l.split("\t")).find(([, path]) => path === dir)?.[0];
    if (meta && meta.split(" ")[1] !== "tree")
      return `${dir} is a ${meta.startsWith("120000") ? "symlink" : "file"} in ${ref}: the factory writes its own .codex files for a codex job; remove it from the repo or use a claude preset`;
  }
  const tracked = new Set((await git(ctx, ["ls-tree", "-r", "--name-only", "-z", ref, "--", ".codex"], cwd)).split("\0").filter(Boolean));
  const hit = codexTargets().find((p) => tracked.has(p));
  return hit ? trackedMessage(hit, `in ${ref}`) : null;
}

/**
 * Writes `<dir>/.codex/`: config.toml (CLAUDE.md as fallback project doc, the inherited environment
 * for shell commands, one `[agents.factory-<role>]` per role, depth 1 so subagents start none, as
 * under Claude), `agents/factory-<role>.toml` (model, optional effort, the agent body plus
 * CODEX_NOTE), `rules/factory.rules` and a `.gitignore` for exactly these files. Same safety as the
 * pi copies: every source read first, a symlinked folder or a tracked target refused (exit 3),
 * atomic writes. `ownOnly` (the main checkout, where the human may keep codex files): an existing
 * target without CODEX_HEADER is refused too. A tracked `.codex/hooks.json` (the kit's) is not touched.
 * @param {Ctx} ctx @param {string} dir
 * @param {{roles: {role: Role|ManagerRole, model: string, effort?: string}[], rules: string, ownOnly: boolean}} what
 */
async function writeCodexFiles(ctx, dir, { roles, rules, ownOnly }) {
  const sources = await Promise.all(roles.map((r) => readAgent(dir, r.role)));
  for (const sub of CODEX_DIRS) {
    if (await isSymlink(join(dir, sub)))
      throw new FactoryError(`${join(dir, sub)} is a symlink: the factory writes codex files only into a real ${sub} folder`, 3);
  }
  const targets = codexTargets(roles.map((r) => r.role));
  const tracked = new Set((await git(ctx, ["ls-files", "-z", "--", ...targets], dir)).split("\0").filter(Boolean));
  const hit = targets.find((r) => tracked.has(r));
  if (hit) throw new FactoryError(trackedMessage(hit, "by git"), 3);
  if (ownOnly) for (const rel of targets) {
    // Only a missing file is free: a folder, a FIFO or a file it cannot read is refused, never replaced.
    const missing = await lstat(join(dir, rel)).then(() => false, (e) => e.code === "ENOENT");
    if (missing) continue;
    const text = (await isRegularFile(join(dir, rel))) ? await readText(join(dir, rel)) : null;
    if (text === null || !text.startsWith(CODEX_HEADER))
      throw new FactoryError(`${rel} is not the factory's: move it away or remove it, then run this again (the factory writes its own codex files here)`, 3);
  }
  const tables = roles.map(({ role }, i) =>
    `[agents.factory-${role}]\ndescription = ${tomlString(descriptionOf(sources[i], role))}\nconfig_file = "./agents/factory-${role}.toml"\n`);
  // The user's shell_environment_policy may pass only core variables: the factory and hc need HC_TERMINAL_ID.
  const config = [`${CODEX_HEADER}project_doc_fallback_filenames = ["CLAUDE.md"]\n`, `[shell_environment_policy]\ninherit = "all"\n`,
    "[agents]\nmax_threads = 8\nmax_depth = 1\n", ...tables].join("\n");
  // tmp + rename: a symlinked target file is replaced, never written through.
  await writeTextAtomic(join(dir, ".codex/.gitignore"), `${CODEX_HEADER}${targets.map((t) => `/${t.slice(".codex/".length)}`).join("\n")}\n`);
  await writeTextAtomic(join(dir, ".codex/config.toml"), config);
  await writeTextAtomic(join(dir, ".codex/rules/factory.rules"), rules);
  for (const [i, { role, model, effort }] of roles.entries()) {
    const lines = [`name = "factory-${role}"`, `description = ${tomlString(descriptionOf(sources[i], role))}`, `model = ${tomlString(model)}`,
      ...(effort ? [`model_reasoning_effort = ${tomlString(effort)}`] : []),
      `developer_instructions = ${tomlString(`${bodyOf(sources[i])}\n\n${CODEX_NOTE}`)}`];
    await writeTextAtomic(join(dir, ".codex/agents", `factory-${role}.toml`), `${CODEX_HEADER}${lines.join("\n")}\n`);
  }
}

/**
 * The manager's codex files in the main checkout (`factory manager start`): its 3 subagents as roles
 * with the preset's manager models (managerModel), the spec-reviewer (a night run's questions) with its job model, MANAGER_RULES. Refuses files the human keeps there.
 * @param {Ctx} ctx @param {Preset} preset @param {string} repo
 */
export async function writeManagerCodexFiles(ctx, preset, repo) {
  const roles = MANAGER_CODEX_ROLES.map((role) => ({ role, ...managerModel(preset, role) }));
  const extra = (await rolesIn(repo, ["spec-reviewer"])).map((role) => ({ role, model: preset.models[role] ?? preset.models["code-reviewer"], effort: preset.effort?.[role] }));
  await writeCodexFiles(ctx, repo, { roles: [...roles, ...extra], rules: MANAGER_RULES, ownOnly: true });
}

/**
 * The start of every codex argv: --no-daemon (a shared Codex daemon would run later sessions with the
 * first terminal's identity, hc), the model, its effort, no rate-limit dialog, the approval mode.
 * @param {string} model @param {string} [effort]
 */
const codexHead = (model, effort) =>
  ["codex", "--no-daemon", "--model", model, ...(effort ? ["-c", `model_reasoning_effort=${tomlString(effort)}`] : []), ...CODEX_NO_NUDGE, CODEX_APPROVAL];

/**
 * The manager's codex argv (`factory manager start`): writes its codex files first (writeManagerCodexFiles),
 * then ["codex", "--no-daemon", "--model", <manager model>, (-c effort), ...CODEX_NO_NUDGE, CODEX_APPROVAL, "--add-dir", wtBase,
 * "--dangerously-bypass-hook-trust", "$factory"]. The trust is the caller's.
 * @param {Ctx} ctx @param {Preset} preset @param {string} repo @param {string} wtBase
 */
export async function managerCodexCommand(ctx, preset, repo, wtBase) {
  await writeManagerCodexFiles(ctx, preset, repo);
  const { model, effort } = managerModel(preset, "manager");
  return [...codexHead(model, effort), "--add-dir", wtBase, "--dangerously-bypass-hook-trust", "$factory"];
}

/**
 * The codex argv (see agentCommand). Writes the worktree's .codex files first: the subagent roles for an
 * agent of a codex preset, none for a role of a codex block (a reviewer and the test-writer start none).
 * @param {Ctx} ctx @param {Preset} preset @param {"lead"|"developer"|CodexRole} role @param {string} worktree @param {string} message
 * @param {{repo: string, wtBase: string, temp?: string}} paths
 */
async function codexCommand(ctx, preset, role, worktree, message, paths) {
  const body = bodyOf(await readAgent(worktree, role));
  const roles = preset.harness === "codex" ? await rolesIn(worktree, CODEX_ROLES) : [];
  await writeCodexFiles(ctx, worktree, { rules: WORKTREE_RULES, ownOnly: false,
    roles: roles.map((role) => ({ role, model: preset.models[role], effort: preset.effort?.[role] })) });
  const { model, effort } = codexRole(preset, role) ?? { model: preset.models[/** @type {Role} */ (role)], effort: preset.effort?.[/** @type {Role} */ (role)] };
  const note = role === "lead" ? `${CODEX_NOTE} ${CODEX_LEAD_NOTE}` : CODEX_NOTE;
  return [...codexHead(model, effort), "--add-dir", join(paths.repo, "factory"), "--add-dir", paths.wtBase,
    ...(paths.temp ? ["--add-dir", paths.temp] : []),
    // Codex loads hooks only from the main checkout, which changes only through factory merge and the human.
    "--dangerously-bypass-hook-trust", "-c", `developer_instructions=${tomlString(`${body}\n\n${note}`)}`, message];
}

/**
 * The argv after `--` of `hc run` for a terminal agent of a job.
 * claude: ["claude", "--permission-mode", "auto", "--agent", `factory-${role}`, ("--model", m), ("--effort", level),
 * ("--agents", json), message]: model and level from the preset when it names them (Preset.own), else the
 * level from the worktree's agent file (claudeEffort) and no model flag; `--agents` only for the lead (claudeAgents).
 * pi: reads the body of <worktree>/.claude/agents/factory-<role>.md; for the lead also writes the
 * .pi/agents copies; trusts <worktree> in ~/.pi/agent/trust.json; then
 * ["pi", "--model", preset.models[role], "--append-system-prompt", body, "--append-system-prompt", note, message],
 * where note is SUBAGENT_NOTE for the developer and `${SUBAGENT_NOTE} ${LEAD_NOTE}` for the lead.
 * codex: writes <worktree>/.codex (writeCodexFiles), then
 * ["codex", "--no-daemon", "--model", model, (-c model_reasoning_effort=…), ...CODEX_NO_NUDGE, CODEX_APPROVAL, "--add-dir", <repo>/factory,
 * "--add-dir", wtBase, (--add-dir temp), "--dangerously-bypass-hook-trust", "-c", developer_instructions=<body + note>, message].
 * A role in a claude preset's codex block (codexRole): the codex argv with the block's model and effort.
 * The Pi-on check and, for codex, codexBlocker and the project trust are the caller's (before any slot
 * or worktree change): this function does not repeat them.
 * @param {Ctx} ctx @param {Preset} preset @param {"lead"|"developer"|CodexRole} role a CodexRole only when codexRole(preset, role) is set
 * @param {string} worktree @param {string} message
 * With `paths.temp` (src/temp-folder.js) `env TMPDIR=… …` stands before it: hc passes no variables on.
 * @param {{repo: string, wtBase: string, temp?: string, resume?: string}} [paths] the main checkout and the worktree base; codex needs them.
 *   resume: the claude session that goes on
 * @returns {Promise<string[]>}
 */
export async function agentCommand(ctx, preset, role, worktree, message, paths) {
  const command = await programCommand(ctx, preset, role, worktree, message, paths);
  if (!paths?.temp) return command;
  const env = command[0] === "claude" ? agentTempEnv(paths.temp) : tempEnv(paths.temp);
  return ["env", ...Object.entries(env).map(([key, value]) => `${key}=${value}`), ...command];
}

/** agentCommand without the variables. @type {typeof agentCommand} */
async function programCommand(ctx, preset, role, worktree, message, paths) {
  if (preset.harness === "codex" || codexRole(preset, role)) {
    if (!paths) throw new Error("agentCommand for codex needs the repo and worktree base");
    return codexCommand(ctx, preset, role, worktree, message, paths);
  }
  if (role !== "lead" && role !== "developer") throw new Error(`${role} does not run on Codex in preset ${preset.name}`);
  if (preset.harness === "claude") {
    const model = preset.own?.models[role];
    const effort = preset.own?.effort[role] ?? await claudeEffort(worktree, role);
    const agents = role === "lead" ? await claudeAgents(worktree, preset) : null;
    return ["claude", "--permission-mode", "auto", "--agent", `factory-${role}`, ...(model ? ["--model", model] : []),
      ...(effort ? ["--effort", effort] : []), ...(agents ? ["--agents", agents] : []), ...(paths?.resume ? ["--resume", paths.resume] : []), message];
  }
  // pi reads --append-system-prompt as a file only when the value is an existing path; a body never is one.
  const body = bodyOf(await readAgent(worktree, role));
  // Developers start no subagents: only the lead needs the copies.
  if (role === "lead") await writeCopies(ctx, preset, worktree);
  await trustDir(ctx, worktree);
  const note = role === "lead" ? `${SUBAGENT_NOTE} ${LEAD_NOTE}` : SUBAGENT_NOTE;
  return ["pi", "--model", preset.models[role], "--append-system-prompt", body, "--append-system-prompt", note, message];
}
