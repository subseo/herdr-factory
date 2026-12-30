// What kind of job it is, in the words the human sees: factory status, the panel, and herdr's names of the job's space and its
// lead's tab. The lead's hc name (lead-hm126) is its address and never changes; hc cannot rename a terminal anyway.
import { herdrRename, herdrSpaces } from "./herdr.js";
import { jobNames } from "./names.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./board.js").Job} Job */

/** What `type` on the board may be. */
export const JOB_TYPES = ["feature", "bugfix", "refactor", "chore", "skeleton", "review"];

/** The type a job has from its start and keeps, null for the others. @param {Pick<Job, "review"|"diagnose">} job */
export const fixedType = (job) => job.review?.length ? "review" : job.diagnose ? "bugfix" : null;

/**
 * The job's type, null when nobody has said it yet: never a guess. The board's wins; a job from an older kit has it only in lead.json.
 * @param {Pick<Job, "type"|"review"|"diagnose">} job @param {Record<string, unknown>} [lead] its lead.json @returns {string|null}
 */
export function typeOf(job, lead = {}) {
  const known = [job.type, fixedType(job), lead.type].find((t) => typeof t === "string" && JOB_TYPES.includes(t));
  return typeof known === "string" ? known : null;
}

/** @param {string|null} type @returns {string|null} */
export const typeWord = (type) => type === "bugfix" ? "bug" : type;

/** `[bug S]`, what is known of both; empty when nothing is. @param {string|null} type @param {unknown} size */
export function typeTag(type, size) {
  const parts = [typeWord(type), typeof size === "string" ? size : null].filter(Boolean);
  return parts.length ? `[${parts.join(" ")}]` : "";
}

/** The type first: a narrow sidebar cuts the end. @param {Pick<Job, "id"|"type"|"review"|"diagnose">} job */
export const spaceName = (job) => [typeWord(typeOf(job)), job.id].filter(Boolean).join(" ");

/** The title of the lead's tab and pane: "Feature Job hm126". @param {Pick<Job, "id"|"type"|"review"|"diagnose"|"lead">} job */
export function leadTitle(job) {
  const word = typeWord(typeOf(job));
  return `${word ? `${word[0].toUpperCase()}${word.slice(1)} ` : ""}Job ${jobNames(job).lead.replace(/^lead-/, "")}`;
}

/**
 * Names the space and the lead's tab and pane by what the job is now, those it gets an id for.
 * @param {Ctx} ctx @param {Job} job @param {{space?: string, tab?: string, pane?: string}} at @returns {Promise<string[]>} warnings
 */
export async function nameWindows(ctx, job, { space, tab, pane }) {
  const name = leadTitle(job);
  const warnings = [space ? await herdrRename(ctx, "space.rename", { id: space, name: spaceName(job) }) : null, tab ? await herdrRename(ctx, "tab.rename", { id: tab, name }) : null,
    pane ? await herdrRename(ctx, "pane.rename", { pane, name }) : null];
  return warnings.filter((w) => w !== null);
}

/** @param {unknown} v @returns {any[]} */
const list = (v) => Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : [];

/**
 * Names the job's space and its lead's tab and pane by what the job is now. A window that does not answer, or a lead that is not in
 * it, is no problem: the names are only for the eye.
 * @param {Ctx} ctx @param {Job} job @returns {Promise<string[]>} warnings
 */
export async function showType(ctx, job) {
  const space = list(await herdrSpaces(ctx)).find((s) => typeof s.id === "string" && s.id === job.space);
  if (!space) return [];
  const lead = jobNames(job).lead;
  const tab = list(space.tabs).find((x) => list(x.terminals).some((t) => t.name === lead));
  const pane = list(tab?.terminals).find((t) => t.name === lead)?.pane;
  return nameWindows(ctx, job, { space: space.id, ...(typeof tab?.id === "string" ? { tab: tab.id } : {}), ...(typeof pane === "string" ? { pane } : {}) });
}
