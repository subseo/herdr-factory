// What a step's runs in VMs say: its size (AC5), its usual time and the budget in core-minutes (AC8), and factory checks --same.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stepKey } from "../src/affected.js";
import { main } from "../src/cli.js";
import { fittingSize } from "../src/step-size.js";
import { usualTimes } from "../src/step-times.js";
import { withinBudget } from "../src/task-budget.js";
import { vmBudget } from "../src/vm-pool.js";
import { validateConfig } from "../src/config.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { git, makeRepo } from "./helpers/git-repo.js";
import { lastJson } from "./helpers/job-setup.js";

const MACHINE = { cpu: "Test CPU", cores: 24 };
/** A green run in a medium VM. @param {object} [more] */
const run = (more) => ({ cores: 4, memoryGb: 8, cpuSeconds: 60, seconds: 60, peakGb: 2, outOfMemory: false, whole: true, ...more });
const three = (/** @type {object} */ more) => [run(more), run(more), run(more)];

test("AC5 the size that fits: small for little, large for a long one that uses its cores, up when the memory is full", () => {
  const fits = (/** @type {object[]} */ runs, /** @type {"small"|"medium"|"large"} */ size = "medium") => { const f = fittingSize(/** @type {any} */ (runs), size); return f && [f.fits, f.memory]; };
  assert.equal(fits([run(), run()]), null, "two runs say nothing yet");
  assert.deepEqual(fits(three({})), ["small", false]);
  assert.deepEqual(fits(three({ peakGb: 3.5 })), ["medium", false], "it would not fit a small one");
  assert.deepEqual(fits(three({ cpuSeconds: 150 })), ["medium", false]);
  assert.deepEqual(fits(three({ cpuSeconds: 700, seconds: 200 })), ["large", false]);
  assert.deepEqual(fits(three({ cpuSeconds: 350, seconds: 100 })), ["medium", false], "a short one gains nothing");
  assert.deepEqual(fits(three({ peakGb: 7 })), ["large", true]);
  assert.deepEqual(fits(three({ peakGb: 3.5, memoryGb: 4, cores: 2 }), "small"), ["medium", true]);
  assert.deepEqual(fits([run({ whole: false, outOfMemory: true })]), ["large", true], "one run without memory is enough");
  assert.deepEqual(fits(three({ peakGb: 11, memoryGb: 12, cores: 8 }), "large"), ["large", true], "there is no larger one");
  assert.equal(fits([run({ whole: false }), run(), run()]), null, "red and disturbed runs do not count");
});

const CONFIG = { version: 1, mainBranch: "main", maxParallel: 2, vm: { image: "debian:trixie" }, reviewers: {}, gate: [],
  components: { core: { paths: ["src/**"], test: "t", queue: { test: "mid" } }, ui: { paths: ["ui/**"], test: "u", queue: { test: "mid" }, size: { test: "small" } } } };

/** A repo with these results, the newest last. @param {object[]} results @param {object} [config] */
async function measured(results, config = CONFIG) {
  const repo = await makeRepo("size", { "factory/project.json": `${JSON.stringify(config, null, 2)}\n`, ".gitignore": "factory/jobs/\n", "src/a.ts": "a\n", "ui/a.ts": "a\n" });
  mkdirSync(join(repo, "factory/jobs/001"), { recursive: true });
  for (const [i, r] of results.entries()) writeFileSync(join(repo, `factory/jobs/001/check-${i + 1}.json`), JSON.stringify({ machine: MACHINE, componentKeys: { core: "k1", ui: "k1" }, ...r }));
  return repo;
}
const result = (/** @type {object} */ more = {}, /** @type {object} */ whole = {}) => ({ steps: [{ component: "core", kind: "test", command: "t", code: 0, place: "vm", ...run(more), outOfMemory: undefined }], ...whole });
const project = (/** @type {string} */ repo) => JSON.parse(readFileSync(join(repo, "factory/project.json"), "utf8")).components;

test("AC5 factory config --size auto and factory update write what is missing, once; a value in the file stays", async () => {
  const repo = await measured([result(), result(), result()]), c = fakeCtx({ cwd: repo });
  assert.equal(await main(["config", "--size", "auto", "--json"], c), 0, c.output.join("\n"));
  assert.deepEqual(lastJson(c).sizes, [{ component: "core", step: "test", size: "small", why: "uses 1 cores, 2 GB" }]);
  assert.deepEqual([project(repo).core.size, project(repo).ui.size], [{ test: "small" }, { test: "small" }]);
  assert.equal(git(repo, "log", "-1", "--format=%s").trim(), "chore(factory): sizes from measured runs");
  assert.equal(await main(["config", "--size", "auto", "--json"], c), 0);
  assert.deepEqual(lastJson(c), { sizes: [], commit: null });

  assert.equal(await main(["config", "--size", "core.test=large", "--json"], c), 0);
  assert.deepEqual(project(repo).core.size, { test: "large" });
  for (const [args, code] of /** @type {[string[], number][]} */ ([[["--size", "core.test=huge"], 2], [["--size", "core.e2e=small"], 2], [["--size", "x.test=small"], 2]])) assert.equal(await main(["config", ...args], c), code);

  const other = await measured([result(), result(), result()]), u = fakeCtx({ cwd: other });
  await main(["update", "--dry-run", "--json"], u);
  assert.equal(lastJson(u).sizes.length, 1);
  assert.equal(project(other).core.size, undefined);
  await main(["update", "--json"], u);
  assert.deepEqual(project(other).core.size, { test: "small" });
});

test("AC5 a size in the file goes up when the step runs out of memory, never down; a project without vm has none", async () => {
  const sized = { ...CONFIG, components: { core: { ...CONFIG.components.core, size: { test: "medium" } } } };
  const repo = await measured([result(), result(), result()], sized), c = fakeCtx({ cwd: repo });
  await main(["config", "--size", "auto", "--json"], c);
  assert.equal(lastJson(c).commit, null);
  const short = await measured([{ machine: MACHINE, steps: [{ component: "core", kind: "test", command: "t", code: 137, place: "vm", ...run(), outOfMemory: true }] }], sized), s = fakeCtx({ cwd: short });
  await main(["config", "--size", "auto", "--json"], s);
  assert.deepEqual(project(short).core.size, { test: "large" });
  const host = await measured([], { ...CONFIG, vm: undefined }), h = fakeCtx({ cwd: host });
  assert.equal(await main(["config", "--size", "auto"], h), 2);
});

test("AC8 the usual time comes from quiet runs of the same size on this machine only", async () => {
  const config = validateConfig(CONFIG), other = { machine: { cpu: "Other", cores: 8 } };
  const repo = await measured([result({ seconds: 60 }), result({ seconds: 62 }), result({ seconds: 300, disturbed: true }), result({ seconds: 20, cores: 8 }), result({ seconds: 500 }, other), result({ seconds: 900, place: undefined })]);
  const { counts } = await vmBudget(fakeCtx({ cwd: repo }), config);
  assert.equal((await usualTimes(repo, counts)).get(stepKey({ component: "core", kind: "test", command: "t" })), 61);
  assert.equal((await usualTimes(repo)).get(stepKey({ component: "core", kind: "test", command: "t" })), 900, "a project on the host keeps its own times");
});

test("AC8 the budget counts cores: 16 cores for 2 jobs and 5 minutes are 40 core-minutes", async () => {
  const config = validateConfig(CONFIG), vm = await vmBudget(fakeCtx({ cwd: "/" }), config);
  assert.equal(vm.share, 8);
  /** @param {string} component @returns {import("../src/affected.js").Step} */
  const step = (component) => ({ component, kind: "test", command: component === "core" ? "t" : "u" });
  assert.deepEqual([vm.cores(step("core")), vm.cores(step("ui"))], [4, 2]);
  const left = (/** @type {number} */ core, /** @type {number} */ ui) => withinBudget([step("core"), step("ui")], { minutes: 5 * vm.share, cores: vm.cores, usual: new Map([[stepKey(step("core")), core], [stepKey(step("ui")), ui]]),
    inTask: () => undefined, free: () => false, fewer: () => null }).later.map((l) => l.component);
  assert.deepEqual(left(600, 1), ["core"], "4 cores for 10 min are 40 core-minutes, but the quick one took its part first");
  assert.deepEqual(left(500, 200), []);
  assert.deepEqual(left(300, 700), ["ui"]);
});

test("AC8 factory checks --same compares only runs of the same files, size and machine", async () => {
  const at = { componentKeys: { core: "k2", ui: "k1" } };
  const repo = await measured([result({ seconds: 60 }), result({ seconds: 63 }), result({ seconds: 90, disturbed: true }), result({ seconds: 500 }, at), result({ seconds: 20, cores: 8 }), result({ seconds: 70, place: undefined })]);
  const now = () => new Date(), c = fakeCtx({ cwd: repo, now });
  assert.equal(await main(["checks", "--same", "--json"], c), 0, c.errors.join("\n"));
  assert.deepEqual(lastJson(c).steps, [{ component: "core", kind: "test", command: "t", cores: 4, memoryGb: 8, machine: "Test CPU 24", runs: 3, disturbed: 1, fastest: 60, slowest: 90, median: 63, quiet: { fastest: 60, slowest: 63 } }]);
  const t = fakeCtx({ cwd: repo, now });
  await main(["checks", "--same"], t);
  assert.match(t.output.join("\n"), /same files, in the same size on the same machine:\ncore test +4 cores, 8 GB +3 runs +1 disturbed +fastest 60 s +median 63 s +slowest 90 s/);
  assert.equal(await main(["checks", "--same", "--spent"], t), 2);
  const none = fakeCtx({ cwd: await measured([]), now });
  await main(["checks", "--same", "3"], none);
  assert.match(none.output.join("\n"), /no step ran twice in VMs/);
});
