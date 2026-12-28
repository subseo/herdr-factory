// Runs one step in a slot of its queue: waits for it, says on stderr for what, writes the slot into the log and gives it back.
import { appendFile } from "node:fs/promises";
import { memoryHold, POOLS } from "./queues.js";
import { holderLabel, takeSlot } from "./slots.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

/**
 * Gives a step's slot back, in up to three tries: while it stays taken, the next step of this check can wait for itself.
 * A slot that cannot be given back never turns a check or a test run into an error.
 * @param {Ctx} ctx @param {{release: () => Promise<void>}} slot @param {string} queue
 */
async function giveBack(ctx, slot, queue) {
  for (let tries = 1; ; tries++) {
    try { return await slot.release(); }
    catch (e) {
      if (tries === 3) return ctx.err(`the ${queue} slot could not be given back (${/** @type {Error} */ (e).message}): it stays taken until this command ends`);
      await ctx.sleep(500);
    }
  }
}

/**
 * Runs `fn` in a slot of the place's queue, or at once when it has none. The slot is held only while `fn` runs.
 * @template T
 * @param {Ctx} ctx
 * @param {{place: ReturnType<typeof import("./queues.js").placeOf>, minFreeGb: number, owner: Parameters<typeof takeSlot>[3], log: string}} opts
 *   `minFreeGb`: a mid or long step waits for that much free memory (memoryHold)
 * @param {(slot: {waitedMs: number, nextRun: () => Promise<void>}) => Promise<T>} fn `nextRun`: to be called before the step runs once more
 * @returns {Promise<T>}
 */
export async function inSlot(ctx, { place: { queue, slots }, minFreeGb, owner, log }, fn) {
  if (!queue) return fn({ waitedMs: 0, nextRun: async () => {} });
  const slot = await takeSlot(ctx.home, POOLS[queue], slots, owner, {
    sleep: ctx.sleep,
    hold: queue === "short" ? undefined : () => memoryHold(ctx, minFreeGb),
    onWait: (holders, held) => ctx.err(held !== null ? `waiting for free memory (${held})`
      : `waiting for a ${queue} slot${holders.length ? ` (busy: ${holders.map(holderLabel).join(", ")})` : ""}`),
  });
  const { waitedMs, nextRun } = slot;
  try {
    await appendFile(log, `\n# ${queue} slot ${slot.slot} taken${waitedMs ? ` after ${waitedMs} ms` : ""}\n`);
    return await fn({ waitedMs, nextRun });
  } finally {
    await giveBack(ctx, slot, queue);
  }
}
