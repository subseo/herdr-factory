// How much of a job is checked before its merge into staging: by the risk of its change and the mode. What a level leaves out the check of staging runs.
// What the steps of each level are is in src/needs.js.
import { riskOf } from "./risk.js";
import { jobMode } from "./mode.js";

/** @typedef {import("./mode.js").Mode} Mode */
/** @typedef {import("./risk.js").Risk} Risk */
/** From little to everything. @typedef {"smoke"|"targeted"|"affected"|"full"} Level */
/** `forced`: why it is full whatever the risk. @typedef {{level: Level, risk: Risk, mode: Mode, why: string, forced?: string}} JobLevel */

/** @type {Record<Risk, {human: Level, standard: Level, autonomous: Level}>} */
const TABLE = {
  small: { human: "smoke", standard: "smoke", autonomous: "targeted" },
  medium: { human: "smoke", standard: "targeted", autonomous: "targeted" },
  high: { human: "affected", standard: "affected", autonomous: "full" },
  unknown: { human: "full", standard: "full", autonomous: "full" },
};

/** @param {Risk} risk @param {Mode} mode @returns {Level} */
export const tableLevel = (risk, mode) => TABLE[risk][mode === "standard" || mode === "autonomous" ? mode : "human"];

/**
 * @param {{config: import("./config.js").ProjectConfig, board: import("./board.js").Board, job: import("./board.js").Job, files: string[], size: string, now: Date}} about `config`: REPO's;
 *   `files`: of the job's diff @returns {JobLevel}
 */
export function levelOf({ config, board, job, files, size, now }) {
  const { risk, why } = riskOf(config, files, size), mode = jobMode(board, job, now);
  const forced = job.repair ? "it repairs the staging branch" : job.fullCheck ? "the human wants it" : undefined;
  return { level: forced ? "full" : tableLevel(risk, mode), risk, mode, why, ...(forced ? { forced } : {}) };
}

/** What a check says before its first step. @param {JobLevel} about */
export const levelLine = ({ level, risk, mode, why, forced }) => forced ? `full check, because ${forced}` : `${risk} risk (${why}), mode ${mode}: ${level}`;
