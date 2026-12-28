// Idle cases shared by test/idle.test.js and test/mod.test.js (the panel's copy of idleOf).
export const now = Date.parse("2026-12-10T12:00:00Z");
export const min = 60_000;
/** @param {Partial<import("../../src/idle.js").IdleJob>} over @returns {import("../../src/idle.js").IdleJob} */
export const job = (over) => ({ id: "001", stage: "build", waitingFor: null, lead: "done", working: false, updated: now - 20 * min, ...over });

/** @type {[import("../../src/idle.js").IdleJob[], number][]} */
export const IDLE_CASES = [
  [[job({ id: "007", stage: "needs-human", waitingFor: "manual check", updated: now - 11 * min }),
    job({ id: "010", stage: "waiting", waitingFor: "011", lead: "idle" })], now],
  [[job({ working: true })], now],
  [[job({ updated: now - 5 * min })], now],
  [[], now],
  [[job({ updated: null })], now],
  [[job({ updated: null, lead: "not running" })], now],
  [[job({ id: "012", stage: "merge-queue" }), job({ id: "013", stage: "merging" }), job({ id: "014", lead: "not running" })], now],
];
