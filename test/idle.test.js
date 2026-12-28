import { test } from "node:test";
import assert from "node:assert/strict";
import { IDLE_MS, idleOf } from "../src/idle.js";
import { IDLE_CASES, job, min, now } from "./helpers/idle-cases.js";

test("less-waiting AC9 idle with reasons when nothing works and every status file is older than 10 min", () => {
  assert.equal(IDLE_MS, 10 * min);
  assert.deepEqual(idleOf(IDLE_CASES[0][0], now),
    { minutes: 11, reasons: ["007 needs the human (manual check)", "010 waits for 011"] });
});

test("less-waiting AC9 not idle: a working terminal, a fresh status file, no active job", () => {
  assert.equal(idleOf([job({ working: true })], now), null);
  assert.equal(idleOf([job({ updated: now - 5 * min })], now), null);
  assert.equal(idleOf([job({}), job({ id: "002", updated: now - 9 * min })], now), null);
  assert.equal(idleOf([], now), null);
});

test("less-waiting AC9 no status file yet: not idle while the lead runs (it just started), idle when it does not", () => {
  assert.equal(idleOf([job({ updated: null })], now), null);
  assert.deepEqual(idleOf([job({ updated: null, lead: "not running" })], now), { minutes: null, reasons: ["001: lead not running"] });
});

test("less-waiting AC9 reasons for the merge queue, merging and a lead not running", () => {
  assert.deepEqual(idleOf(IDLE_CASES[6][0], now)?.reasons,
    ["012 is in the merge queue", "013 is merging", "014: lead not running"]);
});
