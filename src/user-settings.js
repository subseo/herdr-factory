// The user settings file ~/.config/factory/settings.json: choices made once per machine
// (Claude only or Claude + Pi, the active preset), outside every repo.
import { join } from "node:path";
import { FactoryError } from "./errors.js";
import { readText, writeJsonAtomic } from "./files.js";
import { withLock } from "./lock.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/**
 * `preset`: the active preset's name (src/presets.js); missing means Claude Code low.
 * `resume`: Claude sessions report a resume command (the kit's factory-resume hook); only `true` is on.
 * `designCanvas`: the designer may publish a claude.ai canvas (`factory design render` says so); only `true` is on.
 * @typedef {{pi?: boolean, piCodeByFactory?: boolean, preset?: string, resume?: boolean, designCanvas?: boolean, [key: string]: unknown}} UserSettings
 */

export const SETTINGS_HINT = "hint: run factory settings to choose Claude only or Claude + Pi";
/** How texts show the path: the same for every user. */
export const SETTINGS_SHOWN = "~/.config/factory/settings.json";

/** @param {Ctx} ctx @returns {string} */
export const userSettingsPath = (ctx) => join(ctx.home, ".config/factory/settings.json");

/** {} when the file is missing; FactoryError (exit 1) when it is not a JSON object. @param {Ctx} ctx @returns {Promise<UserSettings>} */
export async function readUserSettings(ctx) {
  const text = await readText(userSettingsPath(ctx));
  if (text === null) return {};
  /** @type {unknown} */
  let value;
  let reason = "";
  try { value = JSON.parse(text); } catch (e) { reason = /** @type {Error} */ (e).message; }
  if (!reason && (typeof value !== "object" || value === null || Array.isArray(value))) reason = "not an object";
  if (reason) throw new FactoryError(`${SETTINGS_SHOWN} is not valid JSON (${reason}): fix or delete it, then run factory settings again`, 1);
  return /** @type {UserSettings} */ (value);
}

/**
 * Changes the settings as they are now: two commands may write one after the other, and what one read before is old then. A `change` that returns what it got writes nothing.
 * @param {Ctx} ctx @param {(now: UserSettings) => UserSettings|Promise<UserSettings>} change @returns {Promise<{after: UserSettings, changed: boolean}>}
 */
export const changeUserSettings = (ctx, change) => withLock(`${userSettingsPath(ctx)}.lock`, async () => {
  const before = await readUserSettings(ctx), after = await change(before), changed = JSON.stringify(after) !== JSON.stringify(before);
  if (changed) await writeJsonAtomic(userSettingsPath(ctx), after);
  return { after, changed };
}, "another factory command is changing the settings: run this again");

/**
 * The settings and their hints from one read: [] once `pi` is a boolean, [SETTINGS_HINT] without a
 * choice, [the error] for a broken file (then the settings are {}).
 * @param {Ctx} ctx @returns {Promise<{settings: UserSettings, hints: string[]}>}
 */
export async function readSettingsAndHints(ctx) {
  try {
    const settings = await readUserSettings(ctx);
    return { settings, hints: typeof settings.pi === "boolean" ? [] : [SETTINGS_HINT] };
  } catch (e) {
    if (e instanceof FactoryError) return { settings: {}, hints: [e.message] };
    throw e;
  }
}

/** @param {Ctx} ctx @returns {Promise<string[]>} */
export const settingsHints = async (ctx) => (await readSettingsAndHints(ctx)).hints;
