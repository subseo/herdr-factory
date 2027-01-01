// How the human works on the project now: the autopilot's mode, or a night run. It says whether the next job starts by itself and, with the risk of a
// change (src/risk.js), how much of a job is checked before its merge (src/level.js). Only the manager changes it (factory auto, factory night).
import { activeNight } from "./night.js";

/** @typedef {import("./board.js").Board} Board */
/** @typedef {"manual"|"supervised"|"standard"|"autonomous"} Mode */
/** What `factory auto` turns on. @typedef {"supervised"|"standard"} AutoMode */

/** How strict each is: where the human looks at everything, less is checked before a merge. @type {Record<Mode, number>} */
const STRICT = { manual: 0, supervised: 0, standard: 1, autonomous: 2 };
/** @type {AutoMode[]} */
export const AUTO_MODES = ["supervised", "standard"];

/** @param {unknown} v @returns {v is Mode} */
const isMode = (v) => typeof v === "string" && Object.hasOwn(STRICT, v);

/** The mode an autopilot that is on works in: an older board says none. @param {{mode?: unknown}} auto @returns {AutoMode} */
export const autoMode = ({ mode }) => mode === "supervised" ? "supervised" : "standard";

/** @param {Pick<Board, "auto"|"night">} board @param {Date} now @returns {Mode} */
export const modeNow = (board, now) => activeNight(/** @type {Board} */ (board), now) ? "autonomous" : board.auto.on ? autoMode(board.auto) : "manual";

/** The one that asks for more; `b` when both ask for the same. @param {Mode} a @param {Mode} b @returns {Mode} */
export const stricter = (a, b) => STRICT[a] > STRICT[b] ? a : b;

/** What counts for a job: a stricter mode at once, a looser one only for the jobs that start in it. One that started before there were modes, or whose field
 *  nobody can read, is checked most. @param {Pick<Board, "auto"|"night">} board @param {{mode?: unknown}} job @param {Date} now @returns {Mode} */
export const jobMode = (board, job, now) => stricter(isMode(job.mode) ? job.mode : "autonomous", modeNow(board, now));

/** The autopilot for a program. `mode`: how the human works now, also without it. @param {Pick<Board, "auto"|"night">} board @param {Date} now */
export const autoState = (board, now) => ({ on: board.auto.on, left: board.auto.left, mode: modeNow(board, now) });

/** Is the human there and looks at what is built? @param {Mode} mode */
export const hasHuman = (mode) => STRICT[mode] === 0;
