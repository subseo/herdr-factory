// What a diff needs before its merge into staging, by level, and whether a result has it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfig } from "../src/config.js";
import { redKey } from "../src/job-red.js";
import { lacking, needsOf } from "../src/needs.js";

const RAW = { version: 1, gate: ["lint"], critical: [], components: {
  core: { paths: ["core/**"], setup: "install", test: "core-test" },
  app: { paths: ["app/**", "core/**"], shared: ["core/**"], test: "app-test" },
  ui: { paths: ["ui/**", "core/api.ts"], shared: ["core/**"], gate: ["ui-lint"], test: "ui-test", e2e: "ui-e2e" } } };
const key = (/** @type {string} */ c, /** @type {string} */ kind) => redKey({ component: c, kind });
/** The needs as "ui e2e: smoke". @param {any} over */
function needs({ own = RAW, rules = RAW, level = "smoke", files = ["ui/a.ts"], gone = [], red = {}, design = false } = {}) {
  const r = needsOf({ own: validateConfig(own), rules: validateConfig(rules), level: /** @type {any} */ (level), files, gone: new Set(gone), red: new Map(Object.entries(red)), design,
    isSpec: (_, f) => f.endsWith(".spec.ts") });
  return { ...r, text: r.needs.map(({ step, need }) => `${step.component ?? "repo"} ${step.kind}: ${need}`) };
}
const GATES = ["repo gate: whole"], CORE = ["core setup: whole", "core test: whole"];

test("smoke: what a component owns is tested whole, what it only uses may wait, UI tests only when a spec changed", () => {
  assert.deepEqual(needs({ files: ["core/a.ts"] }).text, [...GATES, ...CORE, "app test: none"]);
  assert.deepEqual(needs({ files: ["core/a.ts", "app/b.ts"] }).text, [...GATES, ...CORE, "app test: whole"]);
  assert.deepEqual(needs({ files: ["core/api.ts"] }).text, [...GATES, ...CORE, "app test: none", "ui gate: whole", "ui test: none", "ui e2e: none"]);
  const ui = (/** @type {object} */ over) => needs(over).text.at(-1);
  assert.equal(ui({ files: ["ui/a.ts"] }), "ui e2e: none");
  assert.equal(ui({ files: ["ui/a.ts", "ui/e2e/a.spec.ts"] }), "ui e2e: smoke");
  assert.equal(ui({ files: ["ui/e2e/a.spec.ts"], gone: ["ui/e2e/a.spec.ts"] }), "ui e2e: none", "nothing to run of a deleted one");
  assert.equal(ui({ files: ["ui/a.ts"], design: true }), "ui e2e: targeted", "somebody picked that design");
});

test("what only `shared` names and no other component owns is the component's own: somebody has to test it", () => {
  const rules = { ...RAW, components: { ...RAW.components, app: { ...RAW.components.app, paths: ["app/**", "core/**", "lib/**"], shared: ["core/**", "lib/**"] } } };
  assert.equal(needs({ own: rules, rules, files: ["lib/x.ts"] }).text.at(-1), "app test: whole");
  assert.equal(needs({ own: rules, rules, files: ["core/x.ts"] }).text.at(-1), "app test: none");
  const both = { ...rules, components: { ...rules.components, ui: { ...RAW.components.ui, paths: ["ui/**", "lib/**"], shared: ["lib/**"] } } };
  assert.deepEqual(needs({ own: both, rules: both, files: ["lib/x.ts"] }).text.filter((t) => / test: /.test(t)), ["app test: whole", "ui test: whole"], "two that only use it");
});

test("targeted: the same test steps, and the UI tests the change can concern; affected: whole steps; full: every component", () => {
  assert.deepEqual(needs({ level: "targeted", files: ["core/api.ts"] }).text, [...GATES, ...CORE, "app test: none", "ui gate: whole", "ui test: none", "ui e2e: targeted"]);
  assert.deepEqual(needs({ level: "affected", files: ["core/api.ts"] }).text, [...GATES, ...CORE, "app test: whole", "ui gate: whole", "ui test: whole", "ui e2e: whole"]);
  assert.deepEqual(needs({ level: "affected" }).text, [...GATES, "ui gate: whole", "ui test: whole", "ui e2e: whole"]);
  assert.equal(needs({ level: "full" }).text.length, 7);
  assert.ok(needs({ level: "full" }).text.every((t) => t.endsWith(": whole")));
});

test("the rules are REPO's: what the branch says about shared, inTask or pick changes nothing; its commands count", () => {
  const branch = (/** @type {object} */ core, /** @type {object} */ ui = {}) => ({ ...RAW, components: { ...RAW.components, core: { ...RAW.components.core, ...core }, ui: { ...RAW.components.ui, ...ui } } });
  assert.deepEqual(needs({ own: branch({ shared: ["core/**"] }), files: ["core/a.ts"] }).text[2], "core test: whole");
  assert.equal(needs({ own: branch({}, { inTask: { e2e: "always" } }) }).text.at(-1), "ui e2e: none");
  assert.equal(needs({ rules: branch({}, { inTask: { e2e: "always" } }) }).text.at(-1), "ui e2e: whole");
  assert.equal(needs({ rules: branch({}, { inTask: { e2e: "never" } }), level: "targeted" }).text.at(-1), "ui e2e: targeted", "never is for the tasks");
  assert.equal(needs({ rules: branch({}, { pick: { e2e: false } }), level: "targeted" }).text.at(-1), "ui e2e: whole");
  assert.equal(needs({ rules: branch({}, { pick: { e2e: false } }) }).text.at(-1), "ui e2e: none");
  assert.equal(needs({ rules: { ...RAW, taskBudget: 0 }, files: ["core/a.ts"] }).text.at(-1), "app test: whole");
  assert.equal(needs({ own: branch({ test: "new" }), files: ["core/a.ts"] }).needs[2].step.command, "new");
  const more = { ...RAW, components: { ...RAW.components, extra: { paths: ["extra/**"], shared: ["extra/**"], test: "x" } } };
  assert.equal(needs({ own: more, files: ["extra/a"] }).text.at(-1), "extra test: whole", "a component only the branch has owns its files");
});

test("what is red in this job runs at every level, also of a component the diff does not touch", () => {
  assert.equal(needs({ files: ["core/a.ts"], red: { [key("app", "test")]: { specs: null } } }).text.at(-1), "app test: whole");
  assert.equal(needs({ red: { [key("ui", "e2e")]: { specs: null } } }).text.at(-1), "ui e2e: whole");
  assert.equal(needs({ red: { [key("ui", "e2e")]: { specs: new Set(["ui/e2e/b.spec.ts"]) } } }).text.at(-1), "ui e2e: smoke");
  assert.deepEqual(needs({ red: { [key("core", "test")]: { specs: null } } }).text.slice(-2), CORE);
  const own = { ...RAW, components: { ...RAW.components, ui: { ...RAW.components.ui, e2e: "another command" } } };
  assert.equal(needs({ own, red: { [key("ui", "e2e")]: { specs: null } } }).text.at(-1), "ui e2e: whole", "a new command does not mend it");
});

test("lacking: what is not green, not whole enough, or green only by another code when it has to be exact", () => {
  const green = (/** @type {string} */ c, /** @type {string} */ kind, more = {}) => ({ component: c, kind, command: `${c}-${kind}`, code: 0, ...more });
  const gates = [{ component: null, kind: "gate", command: "lint", code: 0 }, { component: "ui", kind: "gate", command: "ui-lint", code: 0 }];
  const lacks = (/** @type {any} */ over, /** @type {any[]} */ steps, exact = true) => lacking(needs(over).needs, { steps: [...gates, ...steps] }, { exact }).map((s) => `${s.component} ${s.kind}`);
  const cut = (/** @type {string} */ level) => ({ picked: { specs: 1, of: 3 }, cut: { level, key: "k" } }), spec = { files: ["ui/a.spec.ts"] };
  assert.deepEqual(lacks({}, [green("ui", "test")]), []);
  assert.deepEqual(lacks({}, []), ["ui test"]);
  assert.deepEqual(lacks({}, [{ ...green("ui", "test"), code: 1 }]), ["ui test"]);
  assert.deepEqual(lacks({}, [green("ui", "test", { byKey: true })]), ["ui test"]);
  assert.deepEqual(lacks({}, [green("ui", "test", { byKey: true })], false), []);
  assert.deepEqual(lacks(spec, [green("ui", "test")]), ["ui e2e"]);
  for (const [level, more, missing] of /** @type {[string, object, string[]][]} */ ([["smoke", cut("smoke"), []], ["smoke", cut("targeted"), []], ["targeted", cut("smoke"), ["ui e2e"]], ["targeted", cut("targeted"), []],
    ["affected", cut("targeted"), ["ui e2e"]], ["affected", {}, []], ["smoke", { picked: {}, cut: { task: "t1", key: "k" } }, ["ui e2e"]], ["smoke", { ...cut("targeted"), leftOut: [] }, ["ui e2e"]], ["targeted", cut("whole"), ["ui e2e"]]]))
    assert.deepEqual(lacks({ ...spec, level }, [green("ui", "test"), green("ui", "e2e", more)]), missing, `${level} ${JSON.stringify(more)}`);
  const red = { [key("ui", "test")]: { specs: null } };
  assert.deepEqual(lacks({ red }, [green("ui", "test")]), ["ui test"], "red since then");
  assert.deepEqual(lacking(needs({}).needs, { level: "smoke", later: [{ component: "ui", kind: "test", command: "ui-test" }], steps: gates }, { exact: true }).length, 1, "its own words count for nothing");
});
