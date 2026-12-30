// Presets: named choices of harness (claude, pi or codex) and a model per factory role, written by hand in
// ~/.config/factory/presets.json, plus the built-in "Claude Code low" and "Claude Code high". The factory only reads the file.
// A claude preset may have a `codex` block: the roles in it (tests, reviews, approval) run on Codex.
import { join } from "node:path";
import { CLAUDE_EFFORTS, DEFAULT_MODELS } from "./config.js";
import { FactoryError } from "./errors.js";
import { isObject, readText } from "./files.js";
import { SETTINGS_SHOWN } from "./user-settings.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./board.js").Job} Job */
/** @typedef {import("./user-settings.js").UserSettings} UserSettings */

/** @typedef {"lead"|"developer"|"architect"|"spec-writer"|"code-reviewer"|"security-reviewer"|"ui-reviewer"|"ux-reviewer"|"approver"|"spec-reviewer"|"debugger"} Role */
/** @typedef {"none"|"minimal"|"low"|"medium"|"high"|"xhigh"|"max"|"ultra"} Effort */
/** @typedef {"manager"|"designer"|"recon"|"capability-planner"} ManagerRole */
/** @typedef {"test-writer"|"code-reviewer"|"security-reviewer"|"ui-reviewer"|"ux-reviewer"|"architecture-reviewer"|"approver"|"spec-reviewer"} CodexRole */
/** @typedef {import("./config.js").ClaudeEffort} ClaudeEffort */
/**
 * @typedef {object} Preset
 * @property {string} name
 * @property {"claude"|"pi"|"codex"} harness
 * @property {Record<Role, string> & Partial<Record<ManagerRole, string>>} models
 * @property {Partial<Record<Role|ManagerRole, Effort>>} [effort] codex presets only
 * @property {{models: Partial<Record<Role|"manager", string>>, effort: Partial<Record<Role|"manager", ClaudeEffort>>}} [own]
 *   claude presets: exactly what the file (or a built-in preset) names. A role it leaves out keeps the project's agent file
 * @property {{models: Partial<Record<CodexRole, string>>, effort: Partial<Record<CodexRole, Effort>>}} [codex]
 *   claude presets: the roles that run on Codex
 */

/** Roles in a preset, in this order. Role r is .claude/agents/factory-<r>.md. @type {Role[]} */
export const ROLES = ["lead", "developer", "architect", "spec-writer", "code-reviewer",
  "security-reviewer", "ui-reviewer", "ux-reviewer", "approver", "spec-reviewer", "debugger"];

/** Roles newer than many presets.json files and job branches: a worktree may lack their agent file, and a preset need not name
 *  them. A pi or codex preset then gives them the model and effort of the role named here. @type {Partial<Record<Role, Role>>} */
const FOLLOWS = { "spec-reviewer": "code-reviewer", debugger: "architect" };
export const OPTIONAL_ROLES = /** @type {Role[]} */ (Object.keys(FOLLOWS));

/**
 * The manager and its subagents, for `factory manager start` with a codex preset: optional, only in
 * codex presets (a Claude manager takes its subagents' models from project.json). Unset: the lead's.
 * @type {ManagerRole[]}
 */
export const MANAGER_ROLES = ["manager", "designer", "recon", "capability-planner"];

/** The roles a claude preset's `codex` block may name. @type {CodexRole[]} */
export const CODEX_BLOCK_ROLES = ["test-writer", "code-reviewer", "security-reviewer", "ui-reviewer", "ux-reviewer",
  "architecture-reviewer", "approver", "spec-reviewer"];

/**
 * A role's model and effort in the preset's codex block; null: the role does not run on Codex this way.
 * @param {Preset} preset @param {string} role @returns {{model: string, effort?: Effort}|null}
 */
export function codexRole(preset, role) {
  if (!(/** @type {string[]} */ (CODEX_BLOCK_ROLES)).includes(role)) return null;
  const key = /** @type {CodexRole} */ (role);
  const own = preset.codex?.models[key];
  // An optional role the preset names nowhere runs where the code reviewer runs.
  const optional = /** @type {Role} */ (role);
  const follows = !own && OPTIONAL_ROLES.includes(optional) && !preset.own?.models[optional] && !preset.own?.effort[optional];
  const model = own ?? (follows ? preset.codex?.models["code-reviewer"] : undefined);
  if (!model) return null;
  const effort = preset.codex?.effort[key] ?? (follows ? preset.codex?.effort["code-reviewer"] : undefined);
  return effort ? { model, effort } : { model };
}

/** Does any agent of a job with this preset run on Codex? @param {Preset} preset */
export const usesCodex = (preset) => preset.harness === "codex" || !!preset.codex;

/**
 * A manager role's model and effort in a codex preset; the lead's when the preset does not name it.
 * @param {Preset} preset @param {ManagerRole} role @returns {{model: string, effort?: Effort}}
 */
export function managerModel(preset, role) {
  const own = preset.models[role];
  const model = own ?? preset.models.lead;
  const effort = own ? preset.effort?.[role] : preset.effort?.[role] ?? preset.effort?.lead;
  return effort ? { model, effort } : { model };
}

/**
 * Role → key in DEFAULT_MODELS (the keys the agent templates use, `{{model.code}}` etc.).
 * DEFAULT_MODELS is the list of models; only MANAGER and highPreset() name one beside it.
 * @type {Record<Role, keyof typeof DEFAULT_MODELS>}
 */
const MODEL_KEY = { lead: "lead", developer: "developer", architect: "architect", "spec-writer": "spec-writer",
  "code-reviewer": "code", "security-reviewer": "security", "ui-reviewer": "ui", "ux-reviewer": "ux", approver: "approver",
  "spec-reviewer": "spec-reviewer", debugger: "debugger" };

/**
 * Reasoning efforts a codex preset may name per role: the values the OpenAI API names for
 * reasoning.effort plus `ultra` from Codex's model catalog. Not every model takes every value;
 * Codex refuses an unsupported one at the call.
 * @type {Effort[]}
 */
export const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

/** The default: the models and efforts of the project's agent files. */
export const BUILTIN = "Claude Code low";
/** More tokens for more quality. */
export const BUILTIN_HIGH = "Claude Code high";
/** BUILTIN's name before 0.37.0: boards, jobs and settings.json may still say it. */
const OLD_BUILTIN = "Claude Code";
/** The preset a stored or typed name means: the old name counts as BUILTIN. @param {string} name */
export const presetName = (name) => name === OLD_BUILTIN ? BUILTIN : name;
export const PRESETS_SHOWN = "~/.config/factory/presets.json";
/** @param {Ctx} ctx */
export const presetsPath = (ctx) => join(ctx.home, ".config/factory/presets.json");

// A model id and a preset name end up in argv and in agent frontmatter: no flags, spaces or newlines.
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/~@+-]{0,199}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

/** What `factory manager start` runs on with both built-in presets. */
const MANAGER = /** @type {const} */ ({ model: "opus", effort: "medium" });

/** The default built-in preset, read from DEFAULT_MODELS at call time (never a copy made at import). It names no job role: the agent files count. @returns {Preset} */
export function builtinPreset() {
  const models = /** @type {Record<Role, string>} */ (Object.fromEntries(ROLES.map((r) => [r, DEFAULT_MODELS[MODEL_KEY[r]]])));
  return { name: BUILTIN, harness: "claude", models, own: { models: { manager: MANAGER.model }, effort: { manager: MANAGER.effort } } };
}

/**
 * The built-in preset with every job role at effort high. It names a model only for the code reviewer, so
 * every other role keeps the model of the project (`models` in project.json).
 * @returns {Preset}
 */
export function highPreset() {
  const reviewer = { "code-reviewer": "opus" };
  const effort = /** @type {Record<Role, ClaudeEffort>} */ (Object.fromEntries(ROLES.map((r) => [r, "high"])));
  return { name: BUILTIN_HIGH, harness: "claude", models: { ...builtinPreset().models, ...reviewer },
    own: { models: { manager: MANAGER.model, ...reviewer }, effort: { ...effort, manager: MANAGER.effort } } };
}

/** The built-in presets, the default first. */
const builtins = () => [builtinPreset(), highPreset()];

/** Names a file may not use, in lower case. */
const RESERVED = [BUILTIN, BUILTIN_HIGH, OLD_BUILTIN].map((n) => n.toLowerCase());

/** @param {string} name */
const isPresetName = (name) => [...name].length >= 1 && [...name].length <= 40 && !CONTROL.test(name);

/**
 * Pure check of the parsed file; the presets in file order, without the built-in ones. Collects every
 * problem and throws them at once (FactoryError exit 1).
 * @param {unknown} raw @returns {Preset[]}
 */
export function validatePresets(raw) {
  /** @type {string[]} */
  const problems = [];
  /** @type {Preset[]} */
  const presets = [];
  if (!isObject(raw) || !isObject(raw.presets)) problems.push("presets: must be an object of presets");
  else {
    for (const [name, value] of Object.entries(raw.presets)) {
      // A name with a control character is shown JSON-quoted, so each problem stays on one line.
      const at = `presets.${CONTROL.test(name) ? JSON.stringify(name) : name}`;
      if (!isPresetName(name)) { problems.push(`${at}: not a preset name (1–40 characters, no control characters)`); continue; }
      if (RESERVED.includes(name.toLowerCase())) { problems.push(`${at}: this name is built in, rename or remove it`); continue; }
      if (!isObject(value)) { problems.push(`${at}: must be an object`); continue; }
      const harness = value.harness;
      const okHarness = harness === "claude" || harness === "pi" || harness === "codex";
      if (!okHarness) problems.push(`${at}.harness: must be claude, pi or codex`);
      const models = checkModels(at, value.models, harness, problems);
      const effort = checkEffort(at, value.effort, harness, problems);
      const codex = checkCodexBlock(at, value, harness, problems);
      if (!okHarness || !models || effort === null || codex === null) continue;
      if (harness !== "claude") { presets.push({ name, harness, models, ...(effort ? { effort: withOptionalEffort(effort, value.models) } : {}) }); continue; }
      const own = value.models !== undefined || effort
        ? { models: { .../** @type {object} */ (value.models) }, effort: /** @type {NonNullable<Preset["own"]>["effort"]} */ ({ ...effort }) } : null;
      presets.push({ name, harness, models, ...(own ? { own } : {}), ...(codex ? { codex } : {}) });
    }
  }
  if (problems.length) throw new FactoryError(`${PRESETS_SHOWN} has problems:\n${problems.map((p) => `  ${p}`).join("\n")}`, 1);
  return presets;
}

/** An optional role on another role's model (FOLLOWS) also takes its effort. @param {NonNullable<Preset["effort"]>} effort @param {unknown} named the preset's models as written */
function withOptionalEffort(effort, named) {
  const levels = OPTIONAL_ROLES.filter((r) => !effort[r] && !(isObject(named) && r in named)).map((r) => [r, effort[/** @type {Role} */ (FOLLOWS[r])]]).filter(([, level]) => level);
  return levels.length ? { ...effort, ...Object.fromEntries(levels) } : effort;
}

const SUBAGENT_OF_MANAGER = "a claude preset may name only manager, not its subagents (their models are in factory/project.json)";
/** @param {string} key */
const isManagerSubagent = (key) => key !== "manager" && (/** @type {string[]} */ (MANAGER_ROLES)).includes(key);
/** A key as a problem line shows it: control characters stay on one line. @param {string} key */
const shownKey = (key) => CONTROL.test(key) ? JSON.stringify(key) : key;

/**
 * An `effort` object: known roles, known levels. Adds problems.
 * @param {string} at @param {Record<string, unknown>} effort @param {string[]} roles @param {string[]} levels @param {string[]} problems
 */
function checkLevels(at, effort, roles, levels, problems) {
  for (const [key, value] of Object.entries(effort)) {
    if (!roles.includes(key)) problems.push(`${at}.${shownKey(key)}: unknown role (use ${roles.join(", ")})`);
    else if (!(/** @type {unknown[]} */ (levels)).includes(value)) problems.push(`${at}.${key}: must be one of ${levels.join(", ")}`);
  }
}

/**
 * A preset's optional effort per role (codex: Codex's levels, claude: Claude Code's); undefined when
 * there is none, null when a problem was added.
 * @param {string} at @param {unknown} effort @param {unknown} harness @param {string[]} problems
 * @returns {Preset["effort"]|null}
 */
function checkEffort(at, effort, harness, problems) {
  if (effort === undefined) return undefined;
  if (harness === "pi") { problems.push(`${at}.effort: pi presets have no effort`); return null; }
  if (!isObject(effort)) { problems.push(`${at}.effort: must be an object`); return null; }
  const before = problems.length;
  if (harness === "claude") {
    const subagents = Object.keys(effort).filter(isManagerSubagent);
    for (const key of subagents) problems.push(`${at}.effort.${key}: ${SUBAGENT_OF_MANAGER}`);
    const rest = Object.fromEntries(Object.entries(effort).filter(([key]) => !isManagerSubagent(key)));
    checkLevels(`${at}.effort`, rest, [...ROLES, "manager"], CLAUDE_EFFORTS, problems);
  } else checkLevels(`${at}.effort`, effort, [...ROLES, ...MANAGER_ROLES], EFFORTS, problems);
  return problems.length > before ? null : /** @type {Preset["effort"]} */ (effort);
}

/**
 * A claude preset's `codex` block; undefined when there is none, null when a problem was added.
 * @param {string} at @param {Record<string, unknown>} preset @param {unknown} harness @param {string[]} problems
 * @returns {Preset["codex"]|null}
 */
function checkCodexBlock(at, preset, harness, problems) {
  const block = preset.codex;
  if (block === undefined) return undefined;
  if (harness !== "claude") { problems.push(`${at}.codex: only claude presets have a codex block`); return null; }
  if (!isObject(block)) { problems.push(`${at}.codex: must be an object`); return null; }
  const before = problems.length;
  for (const key of Object.keys(block)) if (key !== "models" && key !== "effort") problems.push(`${at}.codex.${shownKey(key)}: unknown field (use models, effort)`);
  const models = isObject(block.models) ? block.models : {};
  if (!Object.keys(models).length) problems.push(`${at}.codex.models: must name at least one role`);
  for (const [key, id] of Object.entries(models)) {
    const shown = `${at}.codex.models.${shownKey(key)}`;
    if (!(/** @type {string[]} */ (CODEX_BLOCK_ROLES)).includes(key)) { problems.push(`${shown}: unknown role (use ${CODEX_BLOCK_ROLES.join(", ")})`); continue; }
    if (typeof id !== "string" || !MODEL_ID.test(id)) problems.push(`${shown}: not a model id`);
    for (const part of ["models", "effort"]) {
      const claude = preset[part];
      if (isObject(claude) && Object.hasOwn(claude, key)) problems.push(`${shown}: is in ${part} too: a role runs on Claude or on Codex`);
    }
  }
  const effort = block.effort ?? {};
  if (!isObject(effort)) problems.push(`${at}.codex.effort: must be an object`);
  else {
    checkLevels(`${at}.codex.effort`, effort, CODEX_BLOCK_ROLES, EFFORTS, problems);
    for (const key of CODEX_BLOCK_ROLES) if (Object.hasOwn(effort, key) && !Object.hasOwn(models, key)
      && !((/** @type {string[]} */ (OPTIONAL_ROLES)).includes(key) && Object.hasOwn(models, "code-reviewer")))
      problems.push(`${at}.codex.effort.${key}: names no model in codex.models`);
  }
  return problems.length > before ? null : /** @type {NonNullable<Preset["codex"]>} */ ({ models: { ...models }, effort: { ...effort } });
}

/**
 * The models of one preset, complete: a pi or codex preset must name every role; a claude preset may leave
 * out `models` or some roles, which then come from the built-in (Preset.own keeps what it names).
 * null when a problem was added.
 * @param {string} at @param {unknown} models @param {unknown} harness every role but OPTIONAL_ROLES required for pi and codex; manager roles only for codex, `manager` also for claude @param {string[]} problems
 * @returns {Record<Role, string>|null}
 */
function checkModels(at, models, harness, problems) {
  const every = harness === "pi" || harness === "codex";
  const before = problems.length;
  if (models === undefined && !every) return builtinPreset().models;
  if (!isObject(models)) { problems.push(`${at}.models: must be an object`); return null; }
  if (every) for (const r of ROLES) if (!(r in models) && !OPTIONAL_ROLES.includes(r)) problems.push(`${at}.models: ${r} is missing`);
  for (const [key, id] of Object.entries(models)) {
    const managerRole = (/** @type {string[]} */ (MANAGER_ROLES)).includes(key);
    if (harness === "claude" && isManagerSubagent(key)) problems.push(`${at}.models.${key}: ${SUBAGENT_OF_MANAGER}`);
    else if (managerRole && harness !== "codex" && harness !== "claude") problems.push(`${at}.models.${key}: only codex presets have manager roles`);
    else if (!managerRole && !(/** @type {string[]} */ (ROLES)).includes(key)) problems.push(`${at}.models.${CONTROL.test(key) ? JSON.stringify(key) : key}: unknown role (use ${ROLES.join(", ")})`);
    else if (typeof id !== "string" || !MODEL_ID.test(id)) problems.push(`${at}.models.${key}: not a model id`);
  }
  if (problems.length > before) return null;
  const named = /** @type {Preset["models"]} */ (models);
  // pi and codex know no Claude model: an optional role takes another role's.
  const optional = every ? Object.fromEntries(OPTIONAL_ROLES.map((r) => [r, named[/** @type {Role} */ (FOLLOWS[r])]])) : {};
  return { ...builtinPreset().models, ...optional, ...named };
}

/** The built-in presets, then the file's. No file: only the built-in ones. Broken file: FactoryError exit 1. @param {Ctx} ctx @returns {Promise<Preset[]>} */
export async function readPresets(ctx) {
  const text = await readText(presetsPath(ctx));
  if (text === null) return builtins();
  /** @type {unknown} */
  let raw;
  try { raw = JSON.parse(text); } catch (e) {
    throw new FactoryError(`${PRESETS_SHOWN} is not valid JSON (${/** @type {Error} */ (e).message}): fix it, then run this again`, 1);
  }
  return [...builtins(), ...validatePresets(raw)];
}

/** Never throws for a broken file: {presets: the built-in ones, error: <the exit-1 message>}. @param {Ctx} ctx @returns {Promise<{presets: Preset[], error: string|null}>} */
export async function readPresetsSafe(ctx) {
  try { return { presets: await readPresets(ctx), error: null }; }
  catch (e) {
    if (e instanceof FactoryError) return { presets: builtins(), error: e.message };
    throw e;
  }
}

/** A built-in one, also by its old name, without reading the file (a broken presets.json never blocks such a job); else readPresets + exact name match, null when not there. @param {Ctx} ctx @param {string} name @returns {Promise<Preset|null>} */
export async function loadPreset(ctx, name) {
  const builtin = builtins().find((p) => p.name === presetName(name));
  if (builtin) return builtin;
  return (await readPresets(ctx)).find((p) => p.name === name) ?? null;
}

/** The active preset's name: settings.preset when it is a non-empty string, else BUILTIN. @param {UserSettings} settings @returns {string} */
export const activePresetName = (settings) =>
  typeof settings.preset === "string" && settings.preset !== "" ? presetName(settings.preset) : BUILTIN;

/**
 * The preset a job without one gets at its first start, and where it is set: the project's
 * (board.preset, factory settings --preset <name> --project), else the machine's active one.
 * @param {Pick<import("./board.js").Board, "preset">} board @param {UserSettings} settings
 * @returns {{name: string, source: "project"|"machine"}}
 */
export const newJobPreset = (board, settings) => typeof board.preset === "string" && board.preset !== ""
  ? { name: presetName(board.preset), source: "project" } : { name: activePresetName(settings), source: "machine" };

/** The command that takes a project's preset away. */
export const LEAVE_PROJECT_PRESET = "factory settings --preset default --project";

/** Throws piOffError when preset.harness is "pi" and settings.pi !== true. @param {Preset} preset @param {UserSettings} settings */
export function assertPiOn(preset, settings) {
  if (preset.harness === "pi" && settings.pi !== true) throw piOffError(preset.name);
}

/**
 * The preset a started job runs with, for a command that starts no agent (no Pi check): job.preset ?? BUILTIN
 * (a job from before this feature counts as BUILTIN), without its codex block after factory codex-off.
 * Throws goneError (exit 3) when the name is not in presets.json, the exit-1 file error for a broken file.
 * @param {Ctx} ctx @param {Job} job @param {string} [name] @returns {Promise<Preset>}
 */
export async function startedPreset(ctx, job, name = job.preset ?? BUILTIN) {
  const preset = await loadPreset(ctx, name);
  if (!preset) throw goneError(job.id, name);
  if (job.codexOff !== true || !preset.codex) return preset;
  const { codex: _codex, ...claude } = preset;
  return claude;
}

/**
 * The preset an agent of the job starts with: on a first start (`first`: the board, else null) job.preset ?? newJobPreset, else
 * as startedPreset, with its errors; piOffError (exit 3) for a pi preset with Pi off.
 * @param {Ctx} ctx @param {Job} job @param {UserSettings} settings @param {Pick<import("./board.js").Board, "preset">|null} first @returns {Promise<Preset>}
 */
export async function jobPreset(ctx, job, settings, first) {
  const fresh = first && !job.preset ? newJobPreset(first, settings) : null;
  try {
    const preset = await startedPreset(ctx, job, job.preset ?? fresh?.name ?? BUILTIN);
    assertPiOn(preset, settings);
    return preset;
  } catch (e) {
    // Choosing another preset for the machine would change nothing here.
    if (fresh?.source !== "project" || !(e instanceof FactoryError) || e.code !== 3) throw e;
    throw new FactoryError(`${e.message}. It is this project's preset: ${LEAVE_PROJECT_PRESET} goes back to the machine's`, 3, e.data);
  }
}

/** @param {string} name @param {Preset[]} presets */
export const noPresetError = (name, presets) => new FactoryError(
  `no preset "${name}": use one of ${presets.map((p) => p.name).join(", ")}, or add it to ${PRESETS_SHOWN}`, 2);
/** @param {string} name */
export const piOffError = (name) => new FactoryError(
  `preset "${name}" uses pi, but Pi is off in ${SETTINGS_SHOWN}: run factory settings --pi on, or choose a claude preset`, 3);
/** @param {string} jobId @param {string} name */
export const goneError = (jobId, name) => new FactoryError(
  `job ${jobId} uses preset "${name}", which is not in ${PRESETS_SHOWN}: add it back, then run this again`, 3);
