// Which test steps a task's check runs within its budget (src/task-budget.js): the pure rule.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stepKey } from "../src/affected.js";
import { withinBudget } from "../src/task-budget.js";

/** @typedef {import("../src/affected.js").Step} Step */
/** @param {string} component @param {Partial<Step>} [more] @returns {Step} */
const step = (component, more = {}) => ({ component, kind: "test", command: `test ${component}`, ...more });
const [A, B, C] = [step("a"), step("b"), step("c")];
const UI = step("ui", { kind: "e2e", command: "pnpm e2e" });

/**
 * The components that run, and what is left for later.
 * @param {[Step, number|undefined][]} steps with their usual seconds @param {Partial<Parameters<typeof withinBudget>[1]>} [more]
 */
function budget(steps, more = {}) {
  const usual = new Map(steps.flatMap(([st, s]) => s === undefined ? [] : [[stepKey(st), s]]));
  const r = withinBudget(steps.map(([st]) => st), { minutes: 5, usual, inTask: () => undefined, free: () => false, fewer: () => null, ...more });
  return { ...r, run: r.steps.map((st) => st.component), left: r.later.map((l) => [l.component, l.usual]) };
}

test("budget AC11 everything fits: all run and nothing is left; exactly the budget fits too", () => {
  assert.deepEqual(budget([[A, 60], [B, 200]]).later, []);
  assert.deepEqual(budget([[A, 60], [B, 200]]).run, ["a", "b"]);
  assert.deepEqual(budget([[A, 300]]).run, ["a"]);
  assert.deepEqual(budget([[A, 301]]).run, []);
});

test("budget AC11 a step that is too long is left by name, with its usual time", () => {
  const r = budget([[B, 840], [A, 30]]);
  assert.deepEqual(r.run, ["a"]);
  assert.deepEqual(r.later, [{ component: "b", kind: "test", command: "test b", usual: 840 }]);
});

test("budget AC11 when they fit only in part the quick ones run, in the order of the check", () => {
  const r = budget([[A, 150], [B, 200], [C, 120]]);
  assert.deepEqual([r.run, r.left], [["a", "c"], [["b", 200]]]);
});

test("budget AC11 a step nobody has timed runs and takes no room from the others", () => {
  assert.deepEqual(budget([[A, undefined], [B, 290]]).run, ["a", "b"]);
});

test("budget AC11 gate and setup steps always run and do not count", () => {
  const setup = step("a", { kind: "setup" }), gate = step("a", { kind: "gate" });
  assert.deepEqual(budget([[setup, 900], [gate, 900], [A, 290]]).steps, [setup, gate, A]);
});

test("budget AC11 a picked UI step counts with its share of the specs", () => {
  const picked = (/** @type {number} */ of) => ({ ...UI, picked: { specs: 2, of, why: "" } });
  assert.deepEqual(budget([[picked(10), 600], [A, 180]]).run, ["ui", "a"]);
  assert.deepEqual(budget([[picked(10), 600], [A, 181]]).run, ["ui"]);
  assert.deepEqual(budget([[picked(0), 600]]).run, []);
});

test("budget AC11 a UI step that is too long runs a smaller choice when there is one", () => {
  /** @type {number[]} */
  const asked = [];
  const small = { ...UI, picked: { specs: 1, of: 40, why: "over the budget" } };
  const r = budget([[UI, 400], [A, 100]], { fewer: (_, seconds) => { asked.push(seconds); return small; } });
  assert.deepEqual(asked, [200]);
  assert.deepEqual(r.steps, [small, A]);
  assert.deepEqual(r.later, [{ component: "ui", kind: "e2e", command: "pnpm e2e", usual: 400, ran: { specs: 1, of: 40 } }]);
  const none = budget([[UI, 400], [A, 100]]);
  assert.deepEqual([none.run, none.left], [["a"], [["ui", 400]]]);
});

test("budget AC11 inTask: always runs beside the budget, never leaves the step out whatever it takes", () => {
  const inTask = (/** @type {Step} */ st) => /** @type {const} */ ({ a: "always", ui: "never" })[/** @type {"a"|"ui"} */ (st.component)];
  assert.deepEqual(budget([[A, 840], [B, 290]], { inTask }).run, ["a", "b"]);
  const r = budget([[UI, 10], [B, 290]], { inTask, fewer: () => assert.fail("never means never") });
  assert.deepEqual([r.run, r.left], [["b"], [["ui", 10]]]);
  assert.deepEqual(budget([[UI, undefined]], { inTask }).left, [["ui", null]]);
});

test("budget AC11 a free step runs and takes no room; a budget of 0 is off", () => {
  assert.deepEqual(budget([[A, 840], [B, 290]], { free: (st) => st === A }).run, ["a", "b"]);
  assert.deepEqual(budget([[A, 840], [B, 900]], { minutes: 0 }).run, ["a", "b"]);
});
