// Which UI tests a task's changes can concern (src/pick-tests.js): the table of the spec, one case for each row.
import { test } from "node:test";
import assert from "node:assert/strict";
import { listLine, pickSpecs, skipLine, skipLines } from "../src/pick-tests.js";

const spec = (/** @type {string} */ name) => `ui/e2e/${name}.spec.ts`;
const [A, B, C, D] = ["a", "b", "c", "d"].map(spec);
/** Ten tests: a 4, b 3, c 2, d 1. */
const TESTS = new Map([A, A, A, A, B, B, B, C, C, D].map((s, i) => [String(i), { spec: s, project: "", title: [String(i)] }]));
const USES = { [A]: ["ui/src/App.tsx", "ui/src/a.ts"], [B]: ["ui/src/App.tsx", "ui/src/b.ts", "ui/src/bindings.ts"], [C]: ["ui/src/App.tsx"], [D]: ["ui/src/App.tsx", "ui/src/d.ts"] };
/** @param {string[]} changed @param {Record<string, any>} [more] */
const pick = (changed, more = {}) => pickSpecs({ map: { root: "ui/e2e", uses: new Map(Object.entries(USES).map(([s, f]) => [s, new Set(f)])), tests: TESTS },
  changed, added: new Set(), planFiles: [], onDisk: [A, B, C, D, "ui/src/a.ts", "ui/e2e/support/port.ts", "ui/e2e/support/data.json"],
  users: new Map([["ui/e2e/support/port.ts", new Set([B, C])], ["ui/src/bindings.ts", new Set([C])], ["ui/src/types.ts", new Set([C])], ["ui/e2e/support/data.json", new Set([D])]]),
  unsure: new Set(), ignore: ["**/*.md"], ...more });
/** @param {ReturnType<typeof pick>} r */
const specs = (r) => r.specs ?? `whole: ${r.whole}`;

test("pick AC7 each kind of changed file", () => {
  for (const [changed, want, more] of /** @type {[string[], string[]|string, object?][]} */ ([
    [[B], [B]],
    [["ui/e2e/support/port.ts"], [B, C]],
    [["ui/e2e/support/data.json"], [D]],
    [["ui/src/a.ts", "ui/src/x.test.ts"], [A]],
    [["ui/src/a.ts", "ui/notes.md"], [A]],
    [["ui/src/d.ts"], [D]],
    [["ui/src/d.ts", "ui/src/new.tsx"], [D], { added: new Set(["ui/src/new.tsx"]) }],
    // An earlier task added it: a check of that task has it in the map, or nobody knows who uses it.
    [["ui/src/d.ts", "ui/src/earlier.tsx"], "whole: ui/src/earlier.tsx is not in the map"],
    [["ui/src/d.ts", "ui/src/index.css"], "whole: ui/src/index.css is not in the map"],
    [["ui/index.html"], "whole: ui/index.html is not in the map"],
    [["ui/vite.config.ts"], "whole: ui/vite.config.ts is not in the map"],
    [["ui/pnpm-lock.yaml"], "whole: ui/pnpm-lock.yaml is not in the map"],
    [["ui/src/deleted.ts"], "whole: ui/src/deleted.ts is not in the map"],
    [["ui/src/d.ts", "ui/src/deleted.ts", "ui/src/index.css"], "whole: ui/src/deleted.ts and ui/src/index.css are not in the map"],
    // Added, but it has an effect without anybody else's change.
    [["ui/src/new.css"], "whole: ui/src/new.css is not in the map", { added: new Set(["ui/src/new.css"]) }],
    [["ui/postcss.config.js"], "whole: ui/postcss.config.js is not in the map", { added: new Set(["ui/postcss.config.js"]) }],
    [["ui/e2e/screens.txt"], "whole: ui/e2e/screens.txt is not in the map"],
    [["ui/e2e/gone.spec.ts", "ui/src/d.ts"], [D]],
  ])) assert.deepEqual(specs(pick(changed, more)), want, changed.join(", "));
});

test("pick AC7 always with them: a spec without an entry, one named in the plan, one whose imports cannot be read", () => {
  const E = spec("e"), odd = "ui/e2e/flows/login.ts", unit = "ui/e2e/support/port.test.ts";
  assert.deepEqual(specs(pick(["ui/src/d.ts"], { onDisk: [A, B, C, D, E, "ui/src/a.ts"] })), [D, E]);
  assert.deepEqual(specs(pick(["ui/src/d.ts"], { onDisk: [A, B, C, D, E], users: new Map([[E, new Set([A])]]) })), [D, E]);
  assert.deepEqual(specs(pick(["ui/src/d.ts"], { planFiles: ["ui/src/d.ts", "ui/e2e/b.*"] })), [B, D]);
  assert.deepEqual(specs(pick(["ui/src/d.ts"], { unsure: new Set([B]) })), [B, D]);
  // Nobody imports these and the map does not have them: a spec can have any name, and a line for a file that is none does nothing.
  const r = pick(["ui/src/d.ts"], { onDisk: [A, B, C, D, E, odd, unit, "ui/e2e/support/port.ts", "ui/e2e/support/data.json"] });
  assert.deepEqual([r.specs, r.picked, r.of], [[D, E, odd, unit], 2, 5]);
});

test("pick a file that specs import and the app uses too goes by both; types only specs are known to import mean the whole suite", () => {
  assert.deepEqual(specs(pick(["ui/src/bindings.ts"])), [B, C]);
  assert.equal(specs(pick(["ui/src/types.ts"])), "whole: ui/src/types.ts is not in the map");
});

test("pick AC7 the whole suite: nothing known, more than 70 % of the tests, a name that is no line of a list", () => {
  assert.equal(specs(pick(["ui/src/d.ts"], { map: { root: "ui/e2e", uses: new Map(), tests: new Map() } })), "whole: of no spec all files are known: has the tested build source maps?");
  assert.deepEqual(specs(pick([A, B])), [A, B]);
  assert.equal(specs(pick([A, B, D])), "whole: the changes concern 8 of 10 tests");
  assert.equal(specs(pick([])), "whole: no file of the component has changed");
  const odd = "ui/e2e/a › b.spec.ts";
  assert.equal(specs(pick([odd], { onDisk: [A, B, C, D, odd] })), `whole: ${odd} cannot be written into Playwright's list`);
  // A spec that is gone counts neither here nor there.
  const r = pick([D], { onDisk: [A, D] });
  assert.deepEqual([r.specs, r.picked, r.of], [[D], 1, 2]);
});

test("pick the lines of Playwright's lists", () => {
  assert.equal(listLine("ui/e2e", "ui/e2e/x/a.spec.ts"), "x/a.spec.ts");
  assert.equal(listLine(".", "e2e/a.spec.ts"), "e2e/a.spec.ts");
  assert.equal(listLine("ui/e2e", "ui/other/a.spec.ts"), "../other/a.spec.ts");
  for (const bad of ["a > b.ts", "a › b.ts", "#a.ts", "[a].ts", "a.ts:3", " a.ts", "a\nb.ts"]) assert.equal(listLine("e2e", `e2e/${bad}`), null, bad);
  const name = { spec: "ui/e2e/a.spec.ts", project: "chromium", title: ["list > 1", "shows # it"] };
  assert.equal(skipLine("ui/e2e", name), "[chromium] › a.spec.ts › list > 1 › shows # it");
  assert.equal(skipLine("ui/e2e", { ...name, project: "" }), "[] › a.spec.ts › list > 1 › shows # it");
  for (const title of [["a › b"], ["a\nb"], [" a"], ["a "], [""], []]) assert.equal(skipLine("ui/e2e", { ...name, title }), null, JSON.stringify(title));
  for (const project of ["a › b", "a]\n"]) assert.equal(skipLine("ui/e2e", { ...name, project }), null);
});

test("pick a test that is called like the start of another one's path is not left out: its line would take both", () => {
  const t = (/** @type {string} */ id, /** @type {string[]} */ ...title) => ({ id, spec: A, project: "", title });
  const red = [t("1", "list"), t("2", "list", "sorts"), t("3", "a › b")], all = new Map([...red, t("4", "list", "sorts")].map((x) => [x.id, x]));
  assert.deepEqual(skipLines("ui/e2e", red, all).map((l) => [l.test.id, l.line]), [["2", "[] › a.spec.ts › list › sorts"]]);
});
