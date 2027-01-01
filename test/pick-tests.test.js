// Which UI tests a task's changes can concern (src/pick-tests.js): the table of the spec, one case for each row.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fewSpecs, listLine, pickSpecs, skipLine, skipLines } from "../src/pick-tests.js";

const spec = (/** @type {string} */ name) => `ui/e2e/${name}.spec.ts`;
const [A, B, C, D] = ["a", "b", "c", "d"].map(spec);
/** Ten tests: a 4, b 3, c 2, d 1. */
const TESTS = new Map([A, A, A, A, B, B, B, C, C, D].map((s, i) => [String(i), { spec: s, project: "", title: [String(i)] }]));
const USES = { [A]: ["ui/src/App.tsx", "ui/src/a.ts"], [B]: ["ui/src/App.tsx", "ui/src/b.ts", "ui/src/bindings.ts"], [C]: ["ui/src/App.tsx"], [D]: ["ui/src/App.tsx", "ui/src/d.ts"] };
/** @param {string[]} changed @param {Record<string, any>} [more] */
const pick = (changed, more = {}) => pickSpecs({ map: { root: "ui/e2e", dirs: new Set(["ui/e2e"]), uses: new Map(Object.entries(USES).map(([s, f]) => [s, new Set(f)])), tests: TESTS },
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
  assert.equal(specs(pick(["ui/src/d.ts"], { map: { root: "ui/e2e", dirs: new Set(["ui/e2e"]), uses: new Map(), tests: new Map() } })), "whole: of no spec all files are known: has the tested build source maps?");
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

test("pick a second test folder: a new spec there runs, and a helper only its specs import is no file of the app", () => {
  const S = "ui/smoke/s.spec.ts", N = "ui/smoke/n.spec.ts";
  const map = { root: "ui/e2e", dirs: new Set(["ui/e2e", "ui/smoke"]), uses: new Map([[A, new Set(["ui/src/a.ts"])], [B, new Set(["ui/src/b.ts"])], [S, new Set(["ui/src/s.ts"])]]),
    tests: new Map([[A, "1"], [B, "2"], [S, "3"]].map(([s, id]) => [id, { spec: s, project: "", title: [id] }])) };
  const onDisk = [A, B, S, N];
  assert.deepEqual(specs(pick([N, "ui/src/a.ts"], { map, onDisk })), [A, N]);
  assert.deepEqual(specs(pick(["ui/smoke/help.ts"], { map, onDisk: [A, B, S], users: new Map([["ui/smoke/help.ts", new Set([S])]]) })), [S]);
  // Without a testDir everything is the test folder: what a unit test imports from the app is still the app's.
  const flat = { ...map, root: "ui", dirs: new Set(["ui"]) }, unit = "ui/src/x.spec.ts";
  const users = new Map([["ui/src/types.ts", new Set([unit])], ["ui/smoke/help.ts", new Set([S])]]);
  assert.equal(specs(pick(["ui/src/types.ts"], { map: flat, onDisk: [...onDisk, unit, "ui/package.json"], users })), "whole: ui/src/types.ts is not in the map");
  assert.deepEqual(specs(pick(["ui/smoke/help.ts"], { map: flat, onDisk: [A, B, S, "ui/package.json"], users })), [S]);
});

test("pick a test that another file declares: that file is named too, and the test is never left out by a line", () => {
  const SHARED = "ui/e2e/support/shared.ts", t = { id: "s", spec: C, at: SHARED, project: "", title: ["shows it"] };
  const map = { root: "ui/e2e", dirs: new Set(["ui/e2e"]), uses: new Map(Object.entries(USES).map(([s, f]) => [s, new Set(f)])), tests: new Map([...TESTS, ["s", t]]) };
  const r = pick([C], { map });
  assert.deepEqual([r.specs, r.also], [[C], [SHARED, "ui/e2e/support/port.ts"].sort().concat("ui/src/bindings.ts", "ui/src/types.ts")]);
  assert.deepEqual(skipLines("ui/e2e", [t], map.tests), []);
});

/** @param {string[]} changed @param {number} share @param {Record<string, any>} [more] */
const few = (changed, share, more = {}) => fewSpecs({ map: { root: "ui/e2e", dirs: new Set(["ui/e2e"]), uses: new Map(Object.entries(USES).map(([s, f]) => [s, new Set(f)])), tests: TESTS },
  changed, planFiles: [], onDisk: [A, B, C, D, "ui/src/a.ts"], users: new Map(), share, ...more });

test("budget AC11 over the budget: the specs the task changed always run, those its plan line names as long as there is room", () => {
  assert.deepEqual(few([B, A], 0), { specs: [A, B], also: [], picked: 2, of: 4 });
  // A glob in the plan line may fit them all.
  assert.deepEqual(few([D, "ui/src/a.ts"], 0.99, { planFiles: ["ui/e2e/**"] })?.specs, [A, B, D]);
  assert.deepEqual(few([D], 0, { planFiles: ["ui/e2e/**"] })?.specs, [D]);
  assert.deepEqual(few(["ui/src/a.ts"], 0.25, { planFiles: ["ui/e2e/c.*"] })?.specs, [C]);
  const E = spec("e");
  assert.deepEqual(few([E], 0, { onDisk: [A, B, C, D, E] }), { specs: [E], also: [], picked: 1, of: 5 });
});

test("budget AC11 over the budget: no smaller choice without such a spec, for one that is gone, and for a name no list can hold", () => {
  assert.equal(few(["ui/src/a.ts"], 0.9), null);
  assert.equal(few(["ui/e2e/gone.spec.ts"], 0.9), null);
  assert.equal(few(["ui/src/a.ts"], 0, { planFiles: ["ui/e2e/**"] }), null);
  const odd = "ui/e2e/a › b.spec.ts";
  assert.equal(few([odd], 0.9, { onDisk: [A, odd] }), null);
});

test("budget AC11 over the budget: the file a chosen spec declares its tests in is named too", () => {
  const SHARED = "ui/e2e/support/shared.ts";
  const map = { root: "ui/e2e", dirs: new Set(["ui/e2e"]), uses: new Map([[C, new Set()]]), tests: new Map([["s", { id: "s", spec: C, at: SHARED, project: "", title: ["shows it"] }]]) };
  assert.deepEqual(few([C], 0, { map })?.also, [SHARED]);
});
