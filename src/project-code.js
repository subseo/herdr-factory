// The project code: two characters per repo that go into terminal names (lead-hm051), so two
// projects with the same job number never share a name. hc terminal names are machine-wide, so the
// codes live in ~/.config/factory/codes.json, keyed by the repo's real path.
import { realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { FactoryError, sandboxDenied } from "./errors.js";
import { readText, writeJsonAtomic } from "./files.js";
import { withLock } from "./lock.js";
import { slugify } from "./names.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

/** How texts show the path: the same for every user. */
export const CODES_SHOWN = "~/.config/factory/codes.json";
const CODE = /^[a-z0-9]{2}$/;

/**
 * The codes a folder may get, best first: initials of the first two words, then the first letter
 * with each later letter, then the first letter with 0-9, last any letter with a digit. Never two
 * digits. @param {string} folder @returns {string[]}
 */
export function codeCandidates(folder) {
  const slug = slugify(folder);
  const words = slug.split("-");
  const chars = slug.replace(/-/g, "");
  const out = [];
  out.push(words.length > 1 ? words[0][0] + words[1][0] : chars.slice(0, 2));
  for (const c of chars.slice(1)) out.push(chars[0] + c);
  for (let d = 0; d < 10; d++) out.push(`${chars[0]}${d}`);
  for (const l of "abcdefghijklmnopqrstuvwxyz") for (let d = 0; d < 10; d++) out.push(`${l}${d}`);
  // Two digits would make lead-12051 look like an old-form name (lead-12051 of job 12051).
  return [...new Set(out)].filter((c) => CODE.test(c) && !/^\d\d$/.test(c));
}

/** @param {Ctx} ctx @returns {Promise<Record<string, unknown>>} */
async function readCodes(ctx) {
  const text = await readText(join(ctx.home, ".config/factory/codes.json"));
  if (text === null) return {};
  /** @type {unknown} */
  let value;
  let reason = "";
  try { value = JSON.parse(text); } catch (e) { reason = /** @type {Error} */ (e).message; }
  if (!reason && (typeof value !== "object" || value === null || Array.isArray(value))) reason = "not an object";
  else if (!reason && Object.values(/** @type {object} */ (value)).some((v) => typeof v !== "string" || !CODE.test(v)))
    reason = "a code is not two letters or digits";
  else if (!reason && new Set(Object.values(/** @type {object} */ (value))).size !== Object.keys(/** @type {object} */ (value)).length)
    reason = "two repos have the same code";
  if (reason) throw new FactoryError(`${CODES_SHOWN} is not valid (${reason}): fix or delete it, then run this again`, 1);
  return /** @type {Record<string, unknown>} */ (value);
}

/**
 * The repo's code: read, or assigned and saved on first use. Read-check-write under a lock, so two
 * projects starting at once never get the same code. Unknown entries stay.
 * @param {Ctx} ctx @param {string} repo @returns {Promise<string>}
 */
export async function projectCode(ctx, repo) {
  const key = await realpath(repo);
  const known = (await readCodes(ctx))[key];
  if (typeof known === "string") return known;
  const lock = join(ctx.home, ".cache/factory/locks/codes.lock");
  const file = join(ctx.home, ".config/factory/codes.json");
  try {
    return await withLock(lock, async () => {
      const codes = await readCodes(ctx);
      if (typeof codes[key] === "string") return codes[key];
      const taken = new Set(Object.values(codes));
      const code = codeCandidates(basename(key)).find((c) => !taken.has(c));
      if (!code) throw new FactoryError(`${CODES_SHOWN} has no free project code left: delete entries of repos that are gone`, 1);
      codes[key] = code;
      await writeJsonAtomic(file, codes);
      return code;
    }, `${CODES_SHOWN} is locked by another factory command (${lock})`);
  } catch (e) {
    // A command a Codex agent runs is sandboxed: the lock and codes.json lie outside the workspace.
    throw sandboxDenied(e, file) ?? e;
  }
}
