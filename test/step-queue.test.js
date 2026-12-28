// What queue fits a step by its measured time, and what a project.json is missing (queue settings spec, AC 1, 2, 5).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig } from "../src/config.js";
import { duration, fillQueues, measuredSteps, missingQueues, queuesLine } from "../src/step-queue.js";

/** A repo folder with `n` green results of these steps. @param {[string|null, string, string, number, number][]} rows component, kind, command, seconds, n */
function measured(rows) {
  const repo = mkdtempSync(join(tmpdir(), "fx-queue-"));
  mkdirSync(join(repo, "factory/jobs/001"), { recursive: true });
  let file = 0;
  for (const [component, kind, command, seconds, n] of rows)
    for (let i = 0; i < n; i++)
      writeFileSync(join(repo, `factory/jobs/001/check-${++file}.json`), JSON.stringify({ steps: [{ component, kind, command, code: 0, seconds }] }));
  return repo;
}
const comp = (/** @type {string} */ name, /** @type {object} */ more) => ({ paths: [`${name}/**`], ...more });

test("a step fits short under 30 s, mid under 180 s, else long; a gate and fewer than 3 runs fit nothing", async () => {
  const raw = { version: 1, gate: ["fmt"], components: Object.fromEntries([["a", 29], ["b", 30], ["c", 179], ["d", 180], ["few", 5], ["new", 5]]
    .map(([name]) => [name, comp(String(name), { test: `run ${name}` })])) };
  const repo = measured([[null, "gate", "fmt", 1, 3], ["a", "test", "run a", 29, 3], ["b", "test", "run b", 30, 3], ["c", "test", "run c", 179, 3], ["d", "test", "run d", 180, 3],
    ["few", "test", "run few", 5, 2], ["new", "test", "the old command", 5, 9]]);
  const steps = await measuredSteps(repo, validateConfig(raw));
  assert.deepEqual(steps.map((s) => [s.component, s.kind, s.queue, s.median, s.runs, s.fits]), [
    [null, "gate", "short", 1, 3, null],
    ["a", "test", "long", 29, 3, "short"], ["b", "test", "long", 30, 3, "mid"], ["c", "test", "long", 179, 3, "mid"], ["d", "test", "long", 180, 3, "long"],
    ["few", "test", "long", 5, 2, null], ["new", "test", "long", null, 0, null]]);
});

test("only values that are not in the file are missing, also for components named like a property of every object", async () => {
  const raw = JSON.parse(JSON.stringify({ version: 1, components: { constructor: comp("c", { test: "t" }), set: comp("s", { test: "t", e2e: "e", queue: { test: "long" }, note: 1 }),
    none: comp("n", { test: "t", queue: null }), quiet: comp("q", { test: "t", queue: { gate: "mid" } }) } }));
  const repo = measured([["constructor", "test", "t", 2, 3], ["set", "test", "t", 2, 3], ["set", "e2e", "e", 48, 3], ["none", "test", "t", 243, 3]]);
  const missing = missingQueues(raw, await measuredSteps(repo, validateConfig(raw)));
  assert.equal(queuesLine(missing), "constructor test short (2 s), set e2e mid (48 s), none test long (4 min)");
  fillQueues(raw, missing);
  assert.deepEqual(Object.entries(raw.components).map(([name, c]) => [name, c.queue]),
    [["constructor", { test: "short" }], ["set", { test: "long", e2e: "mid" }], ["none", { test: "long" }], ["quiet", { gate: "mid" }]]);
  assert.deepEqual(Object.keys(raw.components.constructor), ["queue", "paths", "test"]);
  assert.deepEqual(missingQueues(raw, await measuredSteps(repo, validateConfig(raw))), []);
});

test("duration shows seconds up to 3 minutes", () => {
  assert.deepEqual([2.4, 179.6, 180, 181, 243].map(duration), ["2 s", "180 s", "180 s", "3 min", "4 min"]);
});
