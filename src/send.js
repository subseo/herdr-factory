// Every message the factory sends to an agent: hc send with retries. A terminal blocked by a
// dialog refuses hc send (`is blocked (question)`), or the dialog takes the text and the agent never
// starts (`started: false`), so one plain send loses the message.
// Two plans, because the sender's Bash timeout differs: an agent's report (`factory report`)
// runs under a 10-minute timeout and may wait minutes; the manager's commands run under the
// 2-minute default and one command may send several messages, so each gets a few seconds.
import { hcSend, startedSince } from "./herdr.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/**
 * Waits in seconds after failed try n (1-based); a wait is taken only if it ends at most budgetS after the first try.
 * @typedef {{waitsS: number[], budgetS: number}} RetryPlan
 */
/** @typedef {{sent: boolean, to: string|null, tries: number, error: string|null, answered: boolean, permanent: boolean}} SendResult */

export const REPORT_RETRY = { waitsS: [15, 30, 60, 120, 240], budgetS: 480 }; // an agent's report; it runs under a 600 s Bash timeout
export const CLI_RETRY = { waitsS: [3, 10], budgetS: 15 }; // a CLI command that sends a line on the side (the manager's commands, factory ask): several messages under a 120 s Bash timeout

/** After hc's own look of about 5 s: how long a receiver that did not start gets once more. */
export const LATE_MS = 5000;

/**
 * The wait in seconds after failed try `n` (1-based), or null when there is none left or it would
 * end later than the plan's budget after the start.
 * @param {RetryPlan} plan @param {number} n @param {number} elapsedS
 */
function nextWait(plan, n, elapsedS) {
  const wait = plan.waitsS[n - 1];
  return wait !== undefined && elapsedS + wait <= plan.budgetS ? wait : null;
}

/** True for an error a retry cannot fix (the sandbox denies hc's writes). @param {string} error */
export const isPermanentSendError = (error) => /read-only file system|os error 30|EROFS|permission denied/i.test(error);

/**
 * hc send with retries. `address` is read before every try; null fails the try with `noAddress`
 * (no hc call). `onFail` runs after every failed try (before the wait decision); `answered`
 * runs before every retry and stops the loop when true. Every wait goes through ctx.sleep and
 * is announced on stderr: `<label> not delivered (try <n>: <error>), next try in <s> s`.
 * Never throws for a failed send.
 * @param {Ctx} ctx
 * @param {{text: string, plan: RetryPlan, address: () => Promise<string|null>, noAddress?: string, label?: string,
 *   onFail?: (f: {to: string|null, tries: number, error: string, since: string}) => Promise<void>,
 *   answered?: () => Promise<boolean>}} opts
 * @returns {Promise<SendResult>}
 */
export async function sendWithRetry(ctx, { text, plan, address, noAddress = "no address", label = "message", onFail, answered }) {
  const start = ctx.now();
  const since = start.toISOString();
  for (let tries = 1; ; tries++) {
    const to = await address();
    const { error, turn } = to ? await hcSend(ctx, to, text) : { error: noAddress, turn: null };
    if (to && turn !== null) {
      // A slow receiver may start just after hc stopped looking: then the message did arrive. Only right
      // away: later work may come from someone else's message, and a double beats a lost one.
      await ctx.sleep(LATE_MS);
      if (await startedSince(ctx, to, turn)) return { sent: true, to, tries, error: null, answered: false, permanent: false };
    }
    if (!error) return { sent: true, to, tries, error: null, answered: false, permanent: false };
    await onFail?.({ to, tries, error, since });
    // A sandbox write denial never goes away by waiting: stop at once.
    if (isPermanentSendError(error)) return { sent: false, to, tries, error, answered: false, permanent: true };
    const wait = nextWait(plan, tries, (ctx.now().getTime() - start.getTime()) / 1000);
    if (wait === null) return { sent: false, to, tries, error, answered: false, permanent: false };
    ctx.err(`${label} not delivered (try ${tries}: ${error}), next try in ${wait} s`);
    await ctx.sleep(wait * 1000);
    // The receiver may have answered the pending message while we waited: sending it again
    // would get it answered twice.
    if (await answered?.()) return { sent: false, to, tries, error, answered: true, permanent: false };
  }
}

/** Quotes a text for POSIX sh: the warning's hc send line is meant to be pasted into a shell. @param {string} text */
export const shQuote = (text) => `'${text.replaceAll("'", "'\\''")}'`;

/** The same, but a word a shell takes as it is stays without quotes. @param {string} word */
export const shWord = (word) => /^[\w@%+=:,./-]+$/.test(word) ? word : shQuote(word);

/**
 * One message from a CLI command to a lead (CLI_RETRY, label `message to <to>`).
 * @param {Ctx} ctx @param {string} to @param {string} text
 * @returns {Promise<string|null>} null when delivered, else the warning
 *   `<last error> (<n> tries) – when the lead is free, send it again: hc send <to> '<text>'`
 *   (<text> quoted for sh: `'` becomes `'\''`)
 */
export async function sendToLead(ctx, to, text) {
  const r = await sendWithRetry(ctx, { text, plan: CLI_RETRY, address: async () => to, label: `message to ${to}` });
  return r.sent ? null : `${r.error} (${r.tries} tries) – when the lead is free, send it again: hc send ${to} ${shQuote(text)}`;
}
