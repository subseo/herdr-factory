// The manager check of the manager-only commands (approve, rework, hold, job start of a paused job, prepare, answer, ask -, capability approve,
// codex-off, triage later, cleanup --old, settings --project, findings with decisions, and panel, which only the manager opens beside itself): they are the human's decisions, so in a herdr terminal they run only
// when that terminal is the board's managerAddress; a plain shell (no HC_TERMINAL_ID) is the
// human. It stops mistakes and simple prompt injection, not an agent that fakes its environment
// (env -u HC_TERMINAL_ID …): best effort, see docs/design.md "Manager-only Commands".
import { readBoard } from "./board.js";
import { FactoryError } from "./errors.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

/** @param {string} cmd @param {string} terminal @param {string} manager */
const notManager = (cmd, terminal, manager) =>
  `${cmd} is for the manager: this terminal (${terminal}) is not managerAddress ${manager} in factory/board.json – report to the manager instead (the manager's own terminal: factory manager claim)`;

/** @param {string} cmd */
const noManager = (cmd) =>
  `${cmd} is for the manager: factory/board.json has no managerAddress – run /factory in the manager's terminal first`;

/** Is this the manager's terminal, or the human's plain shell? @param {Pick<Ctx, "env">} ctx @param {import("./board.js").Board} board */
export const isManager = (ctx, board) => !ctx.env.HC_TERMINAL_ID || ctx.env.HC_TERMINAL_ID === board.managerAddress;

/**
 * Exit 3 unless this terminal may run a manager command. Reads the board without its lock, so a
 * held lock never delays the refusal.
 * @param {Ctx} ctx @param {string} repo
 * @param {"factory approve"|"factory cleanup --old"|"factory job start"|"factory rework"|"factory hold"|"factory prepare"|"factory answer"|"factory ask -"|"factory app"|"factory config"|"factory vm"|"factory capability approve"|"factory findings with decisions"|"factory panel"|"factory night"|"factory codex-off"|"factory triage later"|"factory settings --project"|"factory job new --repair"|"factory staging check"|"factory staging on"|"factory release"|"factory auto"|"factory job full"} cmd
 * @returns {Promise<void>}
 */
export async function assertManager(ctx, repo, cmd) {
  const terminal = ctx.env.HC_TERMINAL_ID;
  if (!terminal) return;
  const address = (await readBoard(repo)).managerAddress;
  const manager = typeof address === "string" && address ? address : null;
  if (terminal === manager) return;
  throw new FactoryError(manager ? notManager(cmd, terminal, manager) : noManager(cmd), 3, { terminal, managerAddress: manager });
}
