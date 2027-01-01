import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_EFFORT, DEFAULT_MODELS, isManifest, validateConfig, loadConfig, weakenedChecks } from "../src/config.js";
import { FactoryError } from "../src/errors.js";

import { EXAMPLE } from "./helpers/fixtures.js";

test("the sourdough example is valid and keeps its values", () => {
  const c = validateConfig(structuredClone(EXAMPLE));
  assert.equal(c.components.ui.e2e, "pnpm e2e");
  assert.deepEqual(c.seed, EXAMPLE.seed);
});

test("defaults: empty config gets main, 3, code + architecture reviewers", () => {
  const c = validateConfig({ version: 1 });
  assert.equal(c.mainBranch, "main");
  assert.equal(c.maxParallel, 3);
  assert.equal(c.maxChecks, undefined);
  assert.equal(c.maxLive, 1);
  assert.deepEqual(c.components, {});
  assert.deepEqual(c.reviewers, { code: { always: true }, architecture: { always: true } });
  assert.deepEqual(c.gate, []);
  assert.equal(c.screenshots, null);
});

test("maxChecks and maxLive must be integers ≥ 1", () => {
  assert.throws(() => validateConfig({ version: 1, maxChecks: 0 }), /maxChecks: must be an integer ≥ 1/);
  assert.throws(() => validateConfig({ version: 1, maxLive: 1.5 }), /maxLive: must be an integer ≥ 1/);
  const c = validateConfig({ version: 1, maxChecks: 4, maxLive: 2 });
  assert.deepEqual([c.maxChecks, c.maxLive], [4, 2]);
});

test("queues, step queues and minFreeGb: defaults and what the file sets", () => {
  const c = validateConfig({ version: 1, components: { a: { paths: ["a/**"], queue: { test: "mid" } }, b: { paths: ["b/**"] } } });
  assert.deepEqual(c.queues, { short: { slots: 4, minutes: 10 }, mid: { slots: 2, minutes: 20 }, long: { slots: 2, minutes: 30 } });
  assert.deepEqual([c.minFreeGb, "maxChecks" in c], [8, false]);
  assert.deepEqual(c.components.a.queue, { gate: "short", test: "mid", e2e: "long" });
  assert.deepEqual(c.components.b.queue, { gate: "short", test: "long", e2e: "long" });
  assert.equal(validateConfig({ version: 1, maxChecks: 3 }).queues.long.slots, 3);
  assert.equal(validateConfig({ version: 1, maxChecks: 3, queues: { long: { slots: 1 } } }).queues.long.slots, 1);
  assert.deepEqual(validateConfig({ version: 1, queues: { mid: { slots: 5 } } }).queues.mid, { slots: 5, minutes: 20 });
  assert.equal(validateConfig({ version: 1, minFreeGb: 0 }).minFreeGb, 0);
  assert.deepEqual([c.tempInRam, validateConfig({ version: 1, tempInRam: false }).tempInRam], [true, false]);
  // What factory init writes is read back the same.
  assert.deepEqual(validateConfig(JSON.parse(JSON.stringify(c))), c);
});

test("queues, step queues and minFreeGb: a wrong value is named", () => {
  const a = (/** @type {object} */ queue) => ({ components: { a: { paths: ["a/**"], queue } } });
  /** @type {[object, RegExp][]} */
  const cases = [
    [{ queues: { huge: {} } }, /queues\.huge: unknown queue \(use short, mid, long\)/],
    [{ queues: [] }, /queues: must be an object/],
    [{ queues: { mid: 3 } }, /queues\.mid: must be an object/],
    [{ queues: { mid: { slots: 0 } } }, /queues\.mid\.slots: must be an integer ≥ 1/],
    [{ queues: { mid: { minutes: 0 } } }, /queues\.mid\.minutes: must be an integer ≥ 1/],
    [{ queues: { mid: { slots: 1.5 } } }, /queues\.mid\.slots: must be an integer ≥ 1/],
    [{ queues: { long: { minute: 45 } } }, /queues\.long\.minute: unknown key \(use slots, minutes\)/],
    [{ minFreeGb: -1 }, /minFreeGb: must be a number ≥ 0/],
    [{ minFreeGb: "8" }, /minFreeGb: must be a number ≥ 0/],
    [{ tempInRam: "no" }, /tempInRam: must be true or false/],
    [a({ test: "huge" }), /components\.a\.queue\.test: must be one of short, mid, long/],
    [a({ setup: "mid" }), /components\.a\.queue\.setup: unknown step \(use gate, test, e2e\)/],
    [a([]), /components\.a\.queue: must be an object/],
  ];
  for (const [raw, message] of cases) assert.throws(() => validateConfig({ version: 1, ...raw }), message);
});

test("budget taskBudget and inTask: defaults, what the file sets, and a wrong value is named", () => {
  const of = (/** @type {object} */ more, /** @type {object} */ component = {}) => validateConfig({ version: 1, components: { app: { paths: ["a/**"], ...component } }, ...more });
  const c = of({});
  assert.deepEqual([c.taskBudget, c.components.app.inTask], [5, {}]);
  const set = of({ taskBudget: 0 }, { inTask: { test: "always", e2e: "never" } });
  assert.deepEqual([set.taskBudget, set.components.app.inTask], [0, { test: "always", e2e: "never" }]);
  assert.deepEqual(validateConfig(JSON.parse(JSON.stringify(set))), set);
  for (const taskBudget of [-1, "5"]) assert.throws(() => of({ taskBudget }), /taskBudget: must be a number ≥ 0/);
  assert.throws(() => of({}, { inTask: { gate: "never" } }), /components\.app\.inTask\.gate: unknown step \(use test, e2e\)/);
  assert.throws(() => of({}, { inTask: { test: "no" } }), /components\.app\.inTask\.test: must be always or never/);
  assert.throws(() => of({}, { inTask: [] }), /components\.app\.inTask: must be an object/);
});

/** A project whose component ui has this `rerun`. @param {unknown} rerun */
const withRerun = (rerun) => validateConfig({ version: 1, components: { ui: { paths: ["ui/**"], e2e: "all", rerun } } });

test("rerun: none unless the file sets a command or null (off); what it sets is read back", () => {
  for (const none of [undefined, null, {}]) assert.equal(withRerun(none).components.ui.rerun, null, JSON.stringify(none));
  assert.deepEqual(withRerun({ e2e: "red" }).components.ui.rerun, { e2e: "red" });
  assert.deepEqual(withRerun({ e2e: null }).components.ui.rerun, { e2e: null });
  // The component has no test command: nothing runs this one, but it is no error.
  assert.deepEqual(withRerun({ test: "red", e2e: null }).components.ui.rerun, { test: "red", e2e: null });
  const c = withRerun({ e2e: "red" });
  assert.deepEqual(validateConfig(JSON.parse(JSON.stringify(c))), c);
});

test("rerun: a wrong value is named", () => {
  /** @type {[unknown, RegExp][]} */
  const cases = [
    ["red", /components\.ui\.rerun: must be an object/],
    [[], /components\.ui\.rerun: must be an object/],
    [{ gate: "x" }, /components\.ui\.rerun\.gate: unknown step \(use test, e2e\)/],
    [{ e2e: 3 }, /components\.ui\.rerun\.e2e: must be a command/],
    [{ e2e: " " }, /components\.ui\.rerun\.e2e: must be a command/],
  ];
  for (const [rerun, message] of cases) assert.throws(() => withRerun(rerun), message);
});

test("weakenedChecks: a rerun command added or changed is weakened, removed or in a new component is not (AC 16)", () => {
  const of = (/** @type {Record<string, unknown>} */ components) => validateConfig({ version: 1, components });
  const ui = (/** @type {object|undefined} */ rerun) => ({ paths: ["ui/**"], test: "t", e2e: "all", rerun });
  const none = of({ ui: ui(undefined) }), one = of({ ui: ui({ e2e: "red" }) }), two = of({ ui: ui({ test: "red", e2e: "red" }) });
  assert.deepEqual(weakenedChecks(none, one), ["components.ui.rerun"]);
  assert.deepEqual(weakenedChecks(one, of({ ui: ui({ e2e: "other" }) })), ["components.ui.rerun"]);
  assert.deepEqual(weakenedChecks(one, two), ["components.ui.rerun"]);
  assert.deepEqual(weakenedChecks(none, two), ["components.ui.rerun"]);
  assert.deepEqual(weakenedChecks(two, one), []);
  assert.deepEqual(weakenedChecks(one, none), []);
  assert.deepEqual(weakenedChecks(one, one), []);
  // Off is the human's: a job may turn it off, but the merge would carry it to main when a job takes it back.
  const off = of({ ui: ui({ e2e: null }) });
  for (const [before, after] of [[none, off], [one, off], [off, off], [off, of({ ui: { paths: ["ui/**"], test: "t" } })]])
    assert.ok(!weakenedChecks(before, after).includes("components.ui.rerun"));
  for (const after of [one, none, of({ ui: ui({ test: null }) })]) assert.deepEqual(weakenedChecks(off, after), ["components.ui.rerun"]);
  assert.deepEqual(weakenedChecks(of({ ui: ui({ test: null }) }), none), [], "a test step has none by itself");
  assert.deepEqual(weakenedChecks(none, of({ ui: ui(undefined), api: { paths: ["api/**"], test: "t", rerun: { test: "red" } } })), []);
});

test("all problems are reported at once with their JSON path", () => {
  const raw = { version: 1, maxParallel: 0, components: { ui: { paths: [], test: 3 } } };
  assert.throws(() => validateConfig(raw), (e) => {
    assert.ok(e instanceof FactoryError);
    assert.match(e.message, /maxParallel: must be an integer ≥ 1/);
    assert.match(e.message, /components\.ui\.paths: must be a non-empty array of strings/);
    assert.match(e.message, /components\.ui\.test: must be a string or null/);
    return true;
  });
});

test("an unknown reviewer key is an error", () => {
  assert.throws(() => validateConfig({ version: 1, reviewers: { perf: { always: true } } }),
    /reviewers\.perf: unknown reviewer \(use security, ux, ui, code, architecture\)/);
});

test("a wrong version is an error", () => {
  assert.throws(() => validateConfig({ version: 2 }), /version: must be 1/);
});

test("loadConfig without project.json tells you to run init", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-"));
  await assert.rejects(loadConfig(dir), /no factory\/project.json – run factory init/);
  mkdirSync(join(dir, "factory"));
  writeFileSync(join(dir, "factory/project.json"), "{ nope");
  await assert.rejects(loadConfig(dir), /factory\/project.json is not valid JSON/);
});

test("ignore: default globs, validated, and a job that adds some weakens main's checks", () => {
  assert.deepEqual(validateConfig({ version: 1 }).ignore, ["**/*.md", "**/*.mdx"]);
  assert.throws(() => validateConfig({ version: 1, ignore: "x" }), /ignore: must be an array of globs/);
  const main = validateConfig({ version: 1 });
  assert.ok(weakenedChecks(main, validateConfig({ version: 1, ignore: [...main.ignore, "src/**"] })).includes("ignore"));
  assert.ok(!weakenedChecks(main, validateConfig({ version: 1 })).includes("ignore"));
});

test("lanes: a wider docs lane or a narrower migrations or perf lane weakens main's checks", () => {
  const main = validateConfig({ version: 1, lanes: { perf: { paths: ["src/hot/**"] } } });
  const job = (/** @type {object} */ lanes) => weakenedChecks(main, validateConfig({ version: 1, lanes: { perf: { paths: ["src/hot/**"] }, ...lanes } }));
  assert.deepEqual(job({ docs: { paths: ["**"] } }), ["lanes.docs"]);
  assert.deepEqual(job({ migrations: { paths: [] } }), ["lanes.migrations"]);
  assert.deepEqual(job({ perf: { paths: [] } }), ["lanes.perf"]);
  assert.deepEqual(job({ docs: { paths: ["**/*.md"] }, migrations: { paths: ["**/migrations/**", "**/*.sql", "db/**"] } }), []);
});

test("reviewers: a job that makes a paths lane always, or narrows its paths under always, weakens main's checks", () => {
  const main = validateConfig({ version: 1, reviewers: { security: { paths: ["src/**"] }, code: { always: true } } });
  const job = (/** @type {object} */ security) => weakenedChecks(main, validateConfig({ version: 1, reviewers: { security, code: { always: true } } }));
  assert.deepEqual(job({ always: true }), ["reviewers.security"]);
  assert.deepEqual(job({ always: true, paths: ["nothing/**"] }), ["reviewers.security"]);
  assert.deepEqual(job({ always: true, paths: ["src/**", "ui/**"] }), []);
  assert.deepEqual(job({ paths: ["src/**", "ui/**"] }), []);
  assert.deepEqual(weakenedChecks(main, validateConfig({ version: 1, reviewers: { security: { paths: ["src/**"] }, code: { paths: ["src/**"] } } })),
    ["reviewers.code"]);
});

test("AC13 design.render: missing → {render: null}, a string is kept, other keys are dropped", () => {
  assert.deepEqual(validateConfig({ version: 1 }).design, { render: null });
  assert.equal(validateConfig({ version: 1, design: { render: "x {html}" } }).design.render, "x {html}");
  assert.deepEqual(validateConfig({ version: 1, design: { render: null, other: 1 } }).design, { render: null });
});

test("AC4 design: a wrong type is a problem in the usual list (exit 1)", () => {
  assert.throws(() => validateConfig({ version: 1, design: { render: 5 } }),
    (e) => e instanceof FactoryError && e.code === 1 &&
      /^factory\/project\.json has problems:/.test(e.message) && /design\.render: must be a string or null/.test(e.message));
  assert.throws(() => validateConfig({ version: 1, design: [] }),
    (e) => e instanceof FactoryError && /design: must be an object/.test(e.message));
});

test("config: app.start must be a non-empty string", () => {
  assert.equal(validateConfig({ version: 1, app: { start: "node x.js" } }).app?.start, "node x.js");
  assert.equal(validateConfig({ version: 1 }).app, undefined);
  for (const app of [{ start: "" }, { start: "  " }, { start: 3 }, {}, "x", []])
    assert.throws(() => validateConfig({ version: 1, app }), /app/);
});

test("weakenedChecks: app.start added or changed is weakened, removed is not", () => {
  const none = validateConfig({ version: 1 }), a = validateConfig({ version: 1, app: { start: "a" } }), b = validateConfig({ version: 1, app: { start: "b" } });
  assert.deepEqual(weakenedChecks(none, a), ["app.start"]);
  assert.deepEqual(weakenedChecks(a, b), ["app.start"]);
  assert.deepEqual(weakenedChecks(a, a), []);
  assert.deepEqual(weakenedChecks(a, none), []);
});

test("effort: unset is {}, known roles and levels are kept", () => {
  assert.deepEqual(validateConfig({ version: 1 }).effort, {});
  assert.deepEqual(validateConfig({ version: 1, effort: { code: "high" } }).effort, { code: "high" });
});

test("effort: unknown role, unknown level, no object", () => {
  assert.throws(() => validateConfig({ version: 1, effort: { "code-reviewer": "high" } }), /effort\.code-reviewer: unknown role \(use lead, developer, .*security.*\)/);
  assert.throws(() => validateConfig({ version: 1, effort: { code: "ultra" } }), /effort\.code: must be one of low, medium, high, xhigh, max/);
  assert.throws(() => validateConfig({ version: 1, effort: ["high"] }), /effort: must map roles to levels/);
});

test("DEFAULT_EFFORT has the keys of DEFAULT_MODELS; only security, the spec review and the debugger are high", () => {
  assert.deepEqual(Object.keys(DEFAULT_EFFORT).sort(), Object.keys(DEFAULT_MODELS).sort());
  assert.deepEqual(Object.entries(DEFAULT_EFFORT).filter(([, e]) => e !== "medium"), [["security", "high"], ["spec-reviewer", "high"], ["debugger", "high"]]);
});

test("the default hotspots hold no manifest or lockfile; isManifest knows them by file name", () => {
  assert.deepEqual(validateConfig({ version: 1 }).hotspots, ["**/migrations/**", "**/*.d.ts", "**/types.*"]);
  for (const p of ["Cargo.toml", "app/package.json", "**/Cargo.lock", "bun.lock", "app/build.gradle.kts"]) assert.equal(isManifest(p), true, p);
  for (const p of ["src/package.json.ts", "crates/**", "types.ts"]) assert.equal(isManifest(p), false, p);
});

test("AC10 models: an unknown role is refused, a known one kept", () => {
  assert.throws(() => validateConfig({ version: 1, models: { "code-reviewer": "opus" } }), /models\.code-reviewer: unknown role \(use lead, developer, .*security.*\)/);
  assert.throws(() => validateConfig({ version: 1, models: { code: 1 } }), /models: must map roles to model names/);
  assert.deepEqual(validateConfig({ version: 1, models: { code: "opus" } }).models, { code: "opus" });
});

test("pick: on unless the file says off; a wrong value is named, and turning it off weakens no check", () => {
  const at = (/** @type {unknown} */ pick) => validateConfig({ version: 1, components: { ui: { paths: ["ui/**"], e2e: "all", ...(pick === undefined ? {} : { pick }) } } });
  assert.deepEqual([undefined, null, {}, { e2e: true }, { e2e: false }].map((p) => at(p).components.ui.pick.e2e), [true, true, true, true, false]);
  assert.throws(() => at(false), /components\.ui\.pick: must be an object/);
  assert.throws(() => at({ e2e: "no" }), /components\.ui\.pick\.e2e: must be true or false/);
  assert.throws(() => at({ test: false }), /components\.ui\.pick\.test: unknown step \(use e2e\)/);
  assert.deepEqual([weakenedChecks(at({}), at({ e2e: false })), weakenedChecks(at({ e2e: false }), at({}))], [[], []]);
});

test("staging: off without releaseBranch; the settings and what is wrong in them", () => {
  const of = (/** @type {object} */ raw) => validateConfig({ version: 1, ...raw });
  const off = of({});
  assert.deepEqual([off.releaseBranch, off.staging, off.release], [null, { every: 10 }, { steps: [] }]);
  const on = of({ mainBranch: "staging", releaseBranch: "release/main", staging: { every: 3 }, release: { steps: [{ name: "update", command: "sh u.sh", more: 1 }] } });
  assert.deepEqual([on.releaseBranch, on.staging, on.release], ["release/main", { every: 3 }, { steps: [{ name: "update", command: "sh u.sh" }] }]);
  /** @type {[object, RegExp][]} */
  const wrong = [[{ releaseBranch: "main" }, /releaseBranch: must be another branch than mainBranch/], [{ mainBranch: "s", releaseBranch: "-x" }, /releaseBranch: must be a branch name/],
    [{ mainBranch: "s", releaseBranch: "a b" }, /releaseBranch: must be a branch name/], [{ mainBranch: "a..b", releaseBranch: "main" }, /mainBranch: must be a branch name/],
    ...[0, 51, "x", 1.5].map((every) => /** @type {[object, RegExp]} */ ([{ staging: { every } }, /staging\.every: must be an integer from 1 to 50/])),
    [{ staging: { evry: 1 } }, /staging\.evry: unknown key/], [{ release: [] }, /release: must be an object/], [{ release: { steps: [{ name: "a" }] } }, /release\.steps: must be an array/],
    [{ release: { steps: [{ name: "a", command: "x" }, { name: "a", command: "y" }] } }, /two steps have the same name/]];
  for (const [raw, message] of wrong) assert.throws(() => of(raw), message);
});

test("weakenedChecks: another branch, another number of merges, a release step that is gone, other or new", () => {
  const step = { name: "update", command: "a" }, of = (/** @type {object} */ raw) => validateConfig({ version: 1, mainBranch: "staging", releaseBranch: "main", ...raw });
  const main = of({ release: { steps: [step] } });
  assert.deepEqual(weakenedChecks(main, of({ release: { steps: [step] } })), []);
  assert.deepEqual(weakenedChecks(main, of({ release: { steps: [{ ...step, command: "true" }] } })), ["release.steps"]);
  assert.deepEqual(weakenedChecks(main, of({ release: { steps: [step, { name: "new", command: "true" }] } })), ["release.steps"], "a new one runs on the human's machine");
  assert.deepEqual(weakenedChecks(main, of({ staging: { every: 50 }, release: { steps: [step] } })), ["staging.every"]);
  assert.deepEqual(weakenedChecks(main, of({ mainBranch: "main", releaseBranch: null })), ["mainBranch", "releaseBranch", "release.steps"]);
});

test("critical and shared: lists of globs, null when nobody has said", () => {
  const of = (/** @type {object} */ over, /** @type {object} */ ui = {}) => validateConfig({ version: 1, components: { ui: { paths: ["ui/**", "core/**"], ...ui } }, ...over });
  assert.deepEqual([of({}).critical, of({}).components.ui.shared], [null, null]);
  assert.deepEqual([of({ critical: [] }).critical, of({}, { shared: ["core/**"] }).components.ui.shared], [[], ["core/**"]]);
  assert.throws(() => of({ critical: "a" }), /critical: must be an array of globs/);
  assert.throws(() => of({}, { shared: [1] }), /components\.ui\.shared: must be an array of globs/);
});

test("weakenedChecks: fewer critical places, a first list, and more that a component only uses", () => {
  const of = (/** @type {object} */ over, /** @type {object} */ ui = {}) => validateConfig({ version: 1, components: { ui: { paths: ["ui/**"], ...ui } }, ...over });
  const two = of({ critical: ["a", "b"] });
  assert.deepEqual(weakenedChecks(two, of({ critical: ["b", "a", "c"] })), []);
  for (const job of [of({ critical: ["a"] }), of({ critical: [] }), of({})]) assert.deepEqual(weakenedChecks(two, job), ["critical"]);
  assert.deepEqual(weakenedChecks(of({}), two), ["critical"], "the security reviewer's paths are mostly more");
  assert.deepEqual(weakenedChecks(of({}), of({})), []);
  const shared = (/** @type {string[]|undefined} */ list) => of({}, list ? { shared: list } : {});
  assert.deepEqual(weakenedChecks(shared(undefined), shared(["a"])), ["components.ui.shared"]);
  assert.deepEqual(weakenedChecks(shared(["a"]), shared(["a", "b"])), ["components.ui.shared"]);
  assert.deepEqual(weakenedChecks(shared(["a", "b"]), shared(["a"])), []);
  assert.deepEqual(weakenedChecks(shared(["a"]), shared(undefined)), []);
});

test("modes AC4 what a job loosens for the jobs after it needs the human: the budget, inTask, pick, shared of a new component, the security paths", () => {
  const of = (/** @type {object} */ over = {}, /** @type {object} */ app = {}) => validateConfig({ version: 1, mainBranch: "staging", releaseBranch: "main", components: { app: { paths: ["app/**"], test: "t", e2e: "e", ...app } }, ...over });
  /** @type {[string, ReturnType<typeof of>, ReturnType<typeof of>][]} */
  const weaker = [["taskBudget", of({ taskBudget: 0 }), of()], ["components.app.inTask", of({}, { inTask: { test: "always" } }), of({}, { inTask: { test: "never" } })], ["components.app.pick", of({}, { pick: { e2e: false } }), of()],
    ["reviewers.security", of({ reviewers: { security: { always: true } } }), of({ reviewers: { security: { always: true, paths: ["x/**"] } } })]];
  for (const [key, main, job] of weaker) {
    assert.deepEqual(weakenedChecks(main, job), [key]);
    assert.deepEqual(weakenedChecks(main, main), []);
    const alone = { mainBranch: "main", releaseBranch: null };
    assert.deepEqual(weakenedChecks({ ...main, ...alone }, { ...job, ...alone }), [], `${key}: without staging it shortens only the checks of tasks`);
    if (key !== "reviewers.security") assert.deepEqual(weakenedChecks(job, main), [], `${key} the other way`);
  }
  assert.deepEqual(weakenedChecks(of({ taskBudget: 9 }), of({ taskBudget: 2 })), [], "it leaves no more out of a merge than a measured time does");
  const critical = { critical: ["app/rights/**"] };
  assert.deepEqual(weakenedChecks(of({ ...critical, reviewers: { security: { always: true } } }), of({ ...critical, reviewers: { security: { always: true, paths: ["x/**"] } } })), [], "critical says it");
  const bill = (/** @type {object} */ more) => of({ components: { app: { paths: ["app/**"], test: "t", e2e: "e" }, bill: { paths: ["bill/**"], test: "b", ...more } } });
  assert.deepEqual([weakenedChecks(of(), bill({})), weakenedChecks(of(), bill({ shared: ["bill/**"] }))], [[], ["components.bill.shared"]]);
});
