// A message of a command or a program to the manager's terminal.
import { readBoard } from "./board.js";
import { CLI_RETRY, sendWithRetry } from "./send.js";

/** True when the manager has it; else the error says why. @param {import("./ctx.js").Ctx} ctx @param {string} repo @param {string} text */
export async function tellManager(ctx, repo, text) {
  const r = await sendWithRetry(ctx, { text, plan: CLI_RETRY, noAddress: "no managerAddress in factory/board.json",
    address: async () => (await readBoard(repo)).managerAddress ?? null });
  if (!r.sent) ctx.err(`message not delivered: ${r.error}`);
  return r.sent;
}
