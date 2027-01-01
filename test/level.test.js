// The level a job is checked at: the whole table, and what is full whatever the risk.
import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfig } from "../src/config.js";
import { levelLine, levelOf, tableLevel } from "../src/level.js";

test("the table", () => {
  const modes = /** @type {const} */ (["manual", "supervised", "standard", "autonomous"]);
  const rows = { small: ["smoke", "smoke", "smoke", "targeted"], medium: ["smoke", "smoke", "targeted", "targeted"], high: ["affected", "affected", "affected", "full"], unknown: ["full", "full", "full", "full"] };
  for (const [risk, levels] of Object.entries(rows)) assert.deepEqual(modes.map((mode) => tableLevel(/** @type {any} */ (risk), mode)), levels, risk);
});

test("a repair and what the human wants checked fully are full; the line says why", () => {
  const config = validateConfig({ version: 1, components: { core: { paths: ["src/**"] } }, critical: [] }), now = new Date("2026-12-10T12:00:00Z");
  const of = (/** @type {object} */ job, files = ["src/a.js"]) => levelOf({ config, board: /** @type {any} */ ({ auto: { on: true, left: null, mode: "supervised" } }), job: /** @type {any} */ ({ mode: "supervised", ...job }), files, size: "M", now });
  assert.equal(levelLine(of({})), "medium risk (core), mode supervised: smoke");
  assert.equal(levelLine(of({ mode: undefined })), "medium risk (core), mode autonomous: targeted");
  assert.equal(levelLine(of({}, ["x.sh"])), "unknown risk (in no component: x.sh), mode supervised: full");
  assert.equal(levelLine(of({ repair: true })), "full check, because it repairs the staging branch");
  assert.equal(levelLine(of({ fullCheck: true })), "full check, because the human wants it");
  assert.equal(of({ fullCheck: true }).level, "full");
});
