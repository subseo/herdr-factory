// What the board says of a release, and how a person reads it. What it does is in src/release.js.
import { oneLine } from "./files.js";
import { isGone } from "./process-id.js";

/** @typedef {import("./board.js").Release} Release */

const ENDS = ["done", "red", "stopped"];
/** @param {Release|null|undefined} r @returns {r is Release} */
export const isOpen = (r) => r != null && !ENDS.includes(r.state);
/** Is its program at work? @param {Release} r */
export const isAtWork = (r) => r.running !== undefined && isGone(/** @type {any} */ (r.running)) !== true;
/** @param {Pick<Release, "version"|"try">} r */
export const branchOf = (r) => `release/${r.version}${r.try > 1 ? `-${r.try}` : ""}`;
/** @param {Pick<Release, "version">} r */
export const tagOf = (r) => `v${r.version}`;
/** @param {Pick<Release, "version"|"sha">} r */
export const named = (r) => `release ${r.version} (${r.sha.slice(0, 7)})`;

/** @param {Release} r */
export function releaseLine(r) {
  const at = named(r), stuck = r.why ? ` – it could not go on: ${oneLine(r.why)}` : "";
  switch (r.state) {
    case "check": return `${at}: ${isAtWork(r) ? "its check runs" : "its check has not ended"}${stuck}`;
    case "checked": return `${at}: checked, its pull request comes next${stuck}`;
    case "open": return `${at} waits for the human's merge: ${r.pr?.url}`;
    case "merged": return `${at}: merged, tag and staging come next${stuck}`;
    case "done": return `${at} is out as ${tagOf(r)}`;
    case "red": return `${at} ended, ${oneLine(r.why ?? "red")} (${r.check})`;
    default: return `${at} was stopped: ${oneLine(r.why ?? "")}`;
  }
}
