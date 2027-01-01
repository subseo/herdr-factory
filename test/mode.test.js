// The modes: what the board says, and what counts for a job.
import assert from "node:assert/strict";
import { test } from "node:test";
import { autoText } from "../src/commands/next.js";
import { autoState, hasHuman, jobMode, modeNow, stricter } from "../src/mode.js";

const NOW = new Date("2026-12-10T12:00:00Z");
/** @param {object} auto @param {object} [night] @returns {any} */
const board = (auto, night) => ({ auto, ...(night ? { night } : {}) });
const OFF = { on: false, left: null }, SUPERVISED = { on: true, left: null, mode: "supervised" }, STANDARD = { on: true, left: 2, mode: "standard" };

test("the text of the autopilot names the same mode as its data, at night too", () => {
  const night = board({ on: true, left: null }, { ended: null, until: null });
  assert.equal(autoText(autoState(night, NOW)), "autopilot on, autonomous (until the backlog is empty)");
  assert.equal(autoText(autoState(board(SUPERVISED), NOW)).startsWith("autopilot on, supervised ("), true);
});

test("the mode is what the board says: off is manual, an older board without a mode is standard, a night run is autonomous", () => {
  assert.equal(modeNow(board(OFF), NOW), "manual");
  assert.equal(modeNow(board({ ...OFF, mode: "supervised" }), NOW), "manual");
  assert.equal(modeNow(board(SUPERVISED), NOW), "supervised");
  assert.equal(modeNow(board(STANDARD), NOW), "standard");
  for (const mode of [undefined, "", 3, "autonomous"]) assert.equal(modeNow(board({ on: true, left: null, mode }), NOW), "standard", String(mode));
  assert.equal(modeNow(board(SUPERVISED, { ended: null, until: null }), NOW), "autonomous");
  assert.equal(modeNow(board(SUPERVISED, { ended: "2026-12-10T06:00:00Z", until: null }), NOW), "supervised");
  assert.equal(modeNow(board(SUPERVISED, { ended: null, until: "2026-12-10T06:00:00Z" }), NOW), "supervised");
});

test("the stricter of the mode a job started in and the mode now counts", () => {
  assert.equal(stricter("manual", "standard"), "standard");
  assert.equal(stricter("autonomous", "standard"), "autonomous");
  assert.equal(jobMode(board(STANDARD), { mode: "supervised" }, NOW), "standard", "stricter now: at once");
  assert.equal(jobMode(board(SUPERVISED), { mode: "standard" }, NOW), "standard", "looser now: not for this job");
  assert.equal(jobMode(board(OFF), { mode: "standard" }, NOW), "standard", "the last job of --jobs turned the autopilot off");
  assert.equal(jobMode(board(OFF), { mode: "supervised" }, NOW), "manual");
  for (const mode of [undefined, null, "fast", 1, "toString"]) assert.equal(jobMode(board(OFF), { mode }, NOW), "autonomous", String(mode));
});

test("the human looks at what is built in manual and supervised", () => {
  assert.deepEqual(["manual", "supervised", "standard", "autonomous"].map((m) => hasHuman(/** @type {any} */ (m))), [true, true, false, false]);
});
