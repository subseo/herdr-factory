// A night run while it is on: who answers (--night the manager, --human the human), what gets recorded, and its end.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseBacklog } from "./backlog.js";
import { readBoard, updateBoard } from "./board.js";
import { loadConfig } from "./config.js";
import { FactoryError } from "./errors.js";
import { readText } from "./files.js";
import { activeNight, endNight, inScope, nightDone } from "./night.js";
import { wantCheck } from "./staging.js";
import { startStagingCheck } from "./staging-check.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./board.js").Board} Board */
/** @typedef {import("./board.js").Job} Job */

/** The flags of approve, rework and answer. */
export const WHO = /** @type {const} */ ({ night: { type: "string" }, human: { type: "boolean" } });
export const WHO_USAGE = '[--night "<why>" | --human]';

/** @param {string} id */
export const parkHint = (id) => `factory night park ${id} "<question>" keeps it for the human`;

/** `--night` as given, checked. @param {Record<string, unknown>} values @returns {string|null} */
export function nightReason(values) {
  if (typeof values.night !== "string") return null;
  if (values.human === true) throw new FactoryError("--night or --human, not both", 2);
  if (!values.night.trim()) throw new FactoryError('--night needs a reason: --night "<why>"', 2);
  return values.night.trim();
}

/**
 * Who decides about a job. Throws when --night is not allowed, and for a job of the run without either flag: the
 * manager must say whose decision it is. Called before the first read and again inside the board lock (the run may
 * end in between). A plain shell is the human.
 * @param {Board} board @param {Job} job @param {Record<string, unknown>} values @param {Pick<Ctx, "now"|"env">} ctx @returns {"human"|"manager"}
 */
export function answerAs(board, job, values, ctx) {
  const why = nightReason(values);
  const night = activeNight(board, ctx.now());
  if (why === null) {
    if (values.human === true || !night || !inScope(night, job) || !ctx.env.HC_TERMINAL_ID) return "human";
    throw new FactoryError(`${job.id} is in the night run: --night "<why>" decides for the human, --human passes on their own answer`, 3);
  }
  if (!night) throw new FactoryError("no night run is on: only the human decides now (without --night, on their word)", 3);
  if (!inScope(night, job)) throw new FactoryError(`${job.id} is not in the scope of night run ${night.run}: it waits for the human`, 3);
  if (job.parked) throw new FactoryError(`${job.id} is parked for the human: ${job.parked.why}`, 3);
  return "manager";
}

/** Inside the board lock, after answerAs said "manager". @param {Board} b @param {string} job @param {string} check @param {string} choice @param {Record<string, unknown>} values @param {Pick<Ctx, "now">} ctx */
export function recordDecision(b, job, check, choice, values, ctx) {
  b.night?.decisions.push({ at: ctx.now().toISOString(), job, check, choice, why: nightReason(values) ?? "" });
}

/**
 * Ends a run whose time is over or that has nothing left to do, and gives the autopilot back. Every command that
 * decides or starts something calls it first.
 * @param {Ctx} ctx @param {string} repo @returns {Promise<string|null>} why it ended now, or null
 */
export async function closeNight(ctx, repo) {
  const { night } = await readBoard(repo);
  if (!night || night.ended) return null;
  const over = await nightOver(ctx, repo);
  if (!over(await readBoard(repo))) return null;
  /** @type {string|null} */
  let why = null;
  await updateBoard(repo, (b) => {
    why = over(b);
    if (why) endNight(b, ctx.now().toISOString(), why);
  });
  if (why) {
    ctx.err(`night run over (${why}): factory night report, and show it to the human`);
    await checkStagingFor(ctx, repo, "the night run has ended");
  }
  return why;
}

/** At both ends of a run staging is checked as a whole, unless its code is green already. Nobody waits for it. @param {Ctx} ctx @param {string} repo @param {string} why @returns {Promise<string|null>} a warning */
export async function checkStagingFor(ctx, repo, why) {
  try { await wantCheck(ctx, repo, why); }
  catch (e) { return /** @type {Error} */ (e).message; }
  return startStagingCheck(ctx, repo);
}

/** Why the board's run is over, or null; the files are read once. @param {Ctx} ctx @param {string} repo @returns {Promise<(b: Board) => string|null>} */
export async function nightOver(ctx, repo) {
  const lines = parseBacklog((await readText(join(repo, "factory/backlog.md"))) ?? "");
  const history = new Set(await readdir(join(repo, "factory/history")).catch(() => /** @type {string[]} */ ([])));
  const { maxParallel } = await loadConfig(repo);
  return (b) => !b.night || b.night.ended ? null : !activeNight(b, ctx.now()) ? "its time is over" : nightDone(b, lines, (id) => history.has(id), maxParallel);
}
