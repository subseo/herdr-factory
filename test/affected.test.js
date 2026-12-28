import { test } from "node:test";
import assert from "node:assert/strict";
import { validateConfig } from "../src/config.js";
import { componentsFor, diffChoice, reviewersFor, stepKey, stepsFor } from "../src/affected.js";
import { EXAMPLE } from "./helpers/fixtures.js";

const config = validateConfig(structuredClone(EXAMPLE));

test("a CSS change touches only the ui component", () => {
  assert.deepEqual(componentsFor(config, ["ui/src/theme.css"]), ["ui"]);
});
test("a file outside every component counts for all", () => {
  assert.deepEqual(componentsFor(config, ["tools/run.sh"]), ["core", "ui"]);
});
test("reviewers for a CSS change: security skipped with the reason", () => {
  const r = reviewersFor(config, ["ui/src/theme.css"]);
  assert.deepEqual(r.picked, ["ux", "ui", "code", "architecture"]);
  assert.deepEqual(r.skipped, [{ key: "security", why: "no changed file matches crates/**, src-tauri/**" }]);
});
test("ux and ui skip a diff that only changes test files, with the reason", () => {
  const c = validateConfig({ ...structuredClone(EXAMPLE), reviewers: { ...EXAMPLE.reviewers, ux: { paths: ["ui/**"] }, ui: { paths: ["ui/**"] } } });
  const r = reviewersFor(c, ["ui/a.test.tsx", "ui/e2e/x.spec.ts"]);
  assert.ok(!r.picked.includes("ux"));
  assert.deepEqual(r.skipped.filter((s) => s.key === "ux"), [{ key: "ux", why: "only test files match ui/**" }]);
  assert.deepEqual(r.skipped.filter((s) => s.key === "ui"), [{ key: "ui", why: "only test files match ui/**" }]);
});
test("ux and ui pick a diff with a source file next to its test", () => {
  const r = reviewersFor(config, ["ui/a.tsx", "ui/a.test.tsx"]);
  assert.ok(r.picked.includes("ux"));
  assert.ok(r.picked.includes("ui"));
});
test("test files do not change code or security", () => {
  const r = reviewersFor(config, ["crates/core/tests/a.rs", "ui/a.test.tsx"]);
  assert.ok(r.picked.includes("code"));
  assert.ok(r.picked.includes("security"));
});

test("steps for ui only: no cargo, order setup, gate, test, e2e", () => {
  const steps = stepsFor(config, ["ui"], { full: false });
  assert.ok(!steps.some((s) => s.command.includes("cargo")));
  assert.deepEqual(steps.map((s) => s.kind), ["setup", "gate", "test", "e2e"]);
});
test("steps: what repeats a red step (last-failed.js) is no part of a step from the config, nor of its name", () => {
  const of = (/** @type {object} */ ui) => stepsFor(validateConfig({ version: 1, components: { ui: { paths: ["ui/**"], ...ui } } }), ["ui"], { full: false });
  assert.deepEqual(of({ setup: "s", gate: ["g"], test: "t", rerun: { test: "red", e2e: "red-e2e" } }), [
    { component: "ui", kind: "setup", command: "s" }, { component: "ui", kind: "gate", command: "g" },
    { component: "ui", kind: "test", command: "t" }]);
  // A green step stays reusable whatever its rerun command says.
  const [step] = of({ test: "t" }), withRerun = { ...step, rerun: "red" };
  assert.equal(stepKey(withRerun), stepKey(step));
});

test("full steps run every component, repo gate first", () => {
  const c = validateConfig({ ...structuredClone(EXAMPLE), gate: ["gitleaks detect"] });
  const steps = stepsFor(c, ["ui"], { full: true });
  assert.deepEqual(steps[0], { component: null, kind: "gate", command: "gitleaks detect" });
  assert.ok(steps.some((s) => s.command === "cargo test --workspace"));
});

test("an ignored file counts for no component", () => {
  assert.deepEqual(componentsFor(config, ["docs/notes.md"]), []);
  assert.deepEqual(componentsFor(config, ["docs/notes.md", "ui/a.ts"]), ["ui"]);
});
test("a component's own path wins over ignore", () => {
  const c = validateConfig({ version: 1, components: { docs: { paths: ["docs/nodes.md"], test: "true" } } });
  assert.deepEqual(componentsFor(c, ["docs/nodes.md"]), ["docs"]);
});

const NO_CORE = { key: "security", why: "no changed file matches crates/**, src-tauri/**" };
const SMALL = (/** @type {string} */ key) => ({ key, why: "small job: the code reviewer covers it" });

test("AC1 diffChoice: a CSS diff of an M job picks ux, ui, code, architecture and skips security", () => {
  assert.deepEqual(diffChoice(config, ["ui/src/theme.css"], "M"),
    { choice: { picked: ["ux", "ui", "code", "architecture"], skipped: [NO_CORE] }, lanes: [] });
});
test("AC1 diffChoice: the same diff of an S job picks only code", () => {
  assert.deepEqual(diffChoice(config, ["ui/src/theme.css"], "S"),
    { choice: { picked: ["code"], skipped: [NO_CORE, SMALL("ux"), SMALL("ui"), SMALL("architecture")] }, lanes: [] });
});
test("AC1 diffChoice: an S job keeps security on its paths, docs and migrations lanes, REVIEWER_KEYS order", () => {
  assert.deepEqual(diffChoice(config, ["crates/core/src/lib.rs"], "S").choice.picked, ["security", "code"]);
  const docs = diffChoice(config, ["README.md"]);
  assert.deepEqual(docs.choice.picked, ["code"]);
  assert.deepEqual(docs.lanes, ["docs"]);
  const sql = diffChoice(config, ["db/migrations/1.sql"], "S");
  assert.deepEqual(sql.choice.picked, ["security", "code"]);
  assert.deepEqual(sql.lanes, ["migrations"]);
  assert.deepEqual(sql.choice.skipped.map((s) => s.key), ["ux", "ui", "architecture"]);
  assert.deepEqual(sql.choice.skipped.at(-1), SMALL("architecture"));
});

test("stepKey: a separator in a component name or a command cannot make two steps one", () => {
  assert.notEqual(stepKey({ component: "a|b", kind: "test", command: "true" }), stepKey({ component: "a", kind: "b|test", command: "true" }));
});
