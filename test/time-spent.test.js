// Where the check time of a repo went (src/time-spent.js, factory checks --spent) and the hint of factory doctor about it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { spentTime } from "../src/time-spent.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { makeRepo } from "./helpers/git-repo.js";
import { lastJson } from "./helpers/job-setup.js";

/** fakeCtx's time. */
const NOW = Date.parse("2026-12-10T12:00:00Z"), DAY = 24 * 60 * 60_000;
const emptyRepo = () => mkdtempSync(join(tmpdir(), "fx-spent-"));
/** A run of a step. @param {number} seconds @param {object} [more] */
const step = (seconds, more = {}) => ({ component: "app", kind: "test", command: "cargo test", code: 0, seconds, ...more });
const gate = { component: null, kind: "gate", command: "make lint" };
let files = 0;
/** Writes a result that is `days` old. @param {string} repo @param {number} days @param {object[]|string} steps @param {{job?: string, name?: string, key?: string, tree?: string, full?: boolean, later?: any}} [more] */
function result(repo, days, steps, { job = "001", name = `check-${++files}.json`, key, tree, full = false, later } = {}) {
  const dir = join(repo, "factory/jobs", job), at = (NOW - days * DAY) / 1000;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), typeof steps === "string" ? steps : JSON.stringify({ full, steps, ...(later === undefined ? {} : { later }), ...(tree ? { treeId: tree } : {}), ...(key ? { treeId: tree ?? "t", componentKeys: { app: key } } : {}) }));
  utimesSync(join(dir, name), at, at);
}
const spent = (/** @type {string} */ repo, days = 7) => spentTime(repo, { days, now: NOW });

test("spent AC15 the steps by minutes: runs, red, reused and picked ones, and the median of whole green runs", async () => {
  const repo = emptyRepo();
  result(repo, 1, [step(600), step(30, gate)]);
  result(repo, 2, [step(300, { code: 1 }), step(0, { ...gate, reused: "check-1" })], { job: "002" });
  result(repo, 3, [step(1200, { rerun: "x", runs: [1000, 200], flaky: { code: 1 } })]);
  result(repo, 3, [step(60, { picked: { specs: 1, of: 9 }, cut: { task: "t1-a", key: "k" } })], { name: "check-t1-a-1.json" });
  // Stopped, but its finished steps took their time.
  result(repo, 4, [step(240)], { name: "partial-check-9.json" });
  result(repo, 7.1, [step(6000)]);
  const r = await spent(repo);
  assert.deepEqual([r.days, r.checks, r.minutes], [7, 5, 40.5]);
  assert.deepEqual(r.steps, [
    { component: "app", kind: "test", command: "cargo test", minutes: 40, runs: 5, red: 1, reused: 0, picked: 1, later: 0, redLater: 0, median: 600 },
    { ...gate, minutes: 0.5, runs: 1, red: 0, reused: 1, picked: 0, later: 0, redLater: 0, median: 30 }]);
  assert.equal((await spent(repo, 2)).steps[0].minutes, 15);
  // A step that was only reused took no time, but it is there.
  const only = emptyRepo();
  result(only, 1, [step(0, { reused: "check-1" })]);
  assert.deepEqual((await spent(only)).steps.map((s) => [s.runs, s.reused, s.median]), [[0, 1, null]]);
});

test("spent AC15 ran again unchanged: the same files were green in an earlier whole run, in any job; --full checks apart", async () => {
  const repo = emptyRepo();
  // Older than the days: still known.
  result(repo, 9, [step(600)], { key: "a", job: "001" });
  result(repo, 3, [step(600)], { key: "a", job: "002" });
  result(repo, 2, [step(900)], { key: "a", job: "002", full: true });
  result(repo, 1, [step(1200)], { key: "b" });
  // Red or only some tests before: that run says nothing. The step's own code wins over that of the result.
  result(repo, 6, [step(60, { code: 1 })], { key: "c" });
  result(repo, 5, [step(60, { cut: { task: "t1-a", key: "k" } })], { key: "c" });
  result(repo, 4, [step(60)], { key: "c" });
  result(repo, 3.9, [step(60, { treeId: "x", componentKeys: { app: "d" } })], { key: "c" });
  result(repo, 3.8, [step(60, { treeId: null })], { key: "c" });
  // Green only by repeating what failed: no whole run was.
  result(repo, 3.7, [step(60, { rerun: "x", whole: false, runs: [50, 10], flaky: { code: 1 } })], { key: "e" });
  result(repo, 3.6, [step(60, { rerun: "x", whole: true })], { key: "e" });
  // Each worktree needs its own setup.
  for (const at of [3.5, 3.4]) result(repo, at, [step(60, { kind: "setup", command: "npm ci" })], { key: "a" });
  // A repo step goes by the whole tree.
  result(repo, 3, [step(60, gate)], { tree: "t1" });
  result(repo, 2, [step(120, gate)], { tree: "t1" });
  result(repo, 1, [step(240, gate)], { tree: "t2" });
  // Without a name for the code nobody knows.
  result(repo, 1, [step(60, gate)]);
  result(repo, 1, [step(60, gate)]);
  const { again } = await spent(repo);
  assert.deepEqual(again, { minutes: 27, full: 15, steps: [{ component: "app", kind: "test", command: "cargo test", minutes: 25, full: 15 }, { ...gate, minutes: 2, full: 0 }] });
});

test("spent AC15 what is no result is skipped: broken files, wrong types, links", async () => {
  const repo = emptyRepo(), away = mkdtempSync(join(tmpdir(), "fx-away-"));
  assert.deepEqual(await spent(repo), { days: 7, checks: 0, minutes: 0, steps: [], again: { minutes: 0, full: 0, steps: [] } });
  result(repo, 1, "{ broken");
  result(repo, 1, "[]");
  result(repo, 1, '{"steps": 3}');
  result(repo, 1, [step(600)], { key: "a" });
  result(repo, 1, /** @type {any} */ ([null, 3, { kind: "test" }, step(/** @type {any} */ ("9")), step(-5), step(1e999), step(1e300), step(0, { runs: [-9] }), step(60, { command: 7 })]), { key: "z" });
  writeFileSync(join(away, "check-1.json"), JSON.stringify({ steps: [step(6000)] }));
  symlinkSync(away, join(repo, "factory/jobs/009"));
  symlinkSync(join(away, "check-1.json"), join(repo, "factory/jobs/001/check-999.json"));
  const r = await spent(repo);
  assert.deepEqual([r.minutes, r.steps.length, r.steps[0].runs, r.steps[0].median, r.again.minutes], [10, 1, 2, 600, 0]);
  // A partial file that could not be removed says nothing beside the result of its check.
  const both = emptyRepo();
  for (const name of ["partial-check-t1-a-1.json", "check-t1-a-1.json", "partial-check-1.json"]) result(both, 1, [step(600)], { name });
  assert.deepEqual([(await spent(both)).checks, (await spent(both)).minutes], [2, 20]);
});

/** @param {string} cwd @param {...string} args */
async function checks(cwd, ...args) {
  const c = fakeCtx({ cwd }), code = await main(["checks", ...args], c);
  return { code, text: c.output.join("\n"), errors: c.errors.join("\n"), c };
}

test("spent AC15 factory checks --spent prints the steps and what ran again unchanged", async () => {
  const repo = await makeRepo("spent", { "a.txt": "a" });
  for (const s of [200, 230, 300]) result(repo, 8, [step(s)]);
  result(repo, 3, [step(800, { picked: { specs: 1, of: 2 }, code: 1 }), step(60, gate)], { key: "a" });
  for (const [i, s] of [800, 900, 460].entries()) result(repo, 2 - i / 10, [step(s)], { key: "a", full: s === 900 });
  result(repo, 1, [step(0, { reused: "check-1" })]);
  const { code, text } = await checks(repo, "--spent");
  assert.equal(code, 0);
  assert.equal(text, [
    "the last 7 days: 50 min in 5 checks",
    "app test   49 min  4 runs  1 red  1 reused  1 picked  median 13 min  cargo test",
    "repo gate  1 min   1 run                              median 60 s    make lint",
    "ran again unchanged: 23 min on files that were green before, 15 of them in --full checks, which repeat everything (most: app test 23 min)",
  ].join("\n"));
  const json = await checks(repo, "--spent", "3", "--json");
  assert.deepEqual([lastJson(json.c).days, lastJson(json.c).steps[0].command], [3, "cargo test"]);
  assert.equal((await checks(await makeRepo("none", { "a.txt": "a" }), "--spent")).text, "the last 7 days: no check has a result");
});

const LEFT = { component: "app", kind: "test", command: "cargo test", usual: 840 };

test("budget --spent counts how often task checks left a step out, and how often the job's next own run of it was red", async () => {
  const repo = await makeRepo("later", { "a.txt": "a" });
  const E2E = { component: "ui", kind: "e2e", command: "e2e", usual: 400, ran: { specs: 1, of: 9 } };
  result(repo, 6, [], { name: "check-t1-a-1.json", later: [LEFT] });
  result(repo, 5, [step(30, gate)], { name: "check-t2-b-1.json", later: [LEFT, E2E] });
  // Another job left nothing out.
  result(repo, 4.5, [step(60, { code: 1 })], { job: "002" });
  // Over its limit: that says nothing about a fault, the next run counts.
  result(repo, 4.2, [step(60, { code: 124, timedOut: true })]);
  result(repo, 4, [step(60, { code: 1 })]);
  // Red again, but that is the same fault.
  result(repo, 3, [step(60, { code: 1 })]);
  result(repo, 2, [step(60)]);
  // What a job's own check leaves for the check of staging is nothing a task left.
  result(repo, 1.8, [], { later: [LEFT] });
  // Left out and then green: no fault.
  result(repo, 1.5, [], { name: "check-t1-a-2.json", later: [LEFT] });
  result(repo, 1, [step(60)]);
  const r = await spent(repo);
  assert.deepEqual(r.steps.map((s) => [s.component, s.later, s.redLater, s.runs]).sort(), [["app", 3, 1, 6], [null, 0, 0, 1], ["ui", 1, 0, 0]].sort());
  assert.equal(r.checks, 9);
  assert.match((await checks(repo, "--spent")).text, /^app test .* 3 left out, 1 red later .*cargo test$/m);
  // Left out before these days, found in them.
  assert.deepEqual((await spent(repo, 4.1)).steps.filter((s) => s.component === "app").map((s) => [s.later, s.redLater]), [[1, 1]]);
});

test("budget --spent skips a list of left-out steps that is none", async () => {
  const repo = emptyRepo();
  for (const [i, later] of ["x", {}, [null, 3, { kind: "test" }, { ...LEFT, command: 7 }, { ...LEFT, component: 3 }]].entries()) result(repo, 1, [step(60)], { name: `check-t1-a-${i + 1}.json`, later });
  const r = await spent(repo);
  assert.deepEqual(r.steps.map((s) => [s.component, s.later, s.runs]), [["app", 0, 3]]);
});

test("spent only the longest steps get a line, and a name or a command is one plain line", async () => {
  const repo = await makeRepo("spent", { "a.txt": "a" });
  for (let i = 1; i <= 20; i++) result(repo, 1, [step(60 * i, { component: `c${i}`, command: "x".repeat(300) })]);
  result(repo, 1, [step(6000, { component: "odd\nname\u001b[31m", command: "a\nb" })]);
  const lines = (await checks(repo, "--spent")).text.split("\n");
  assert.equal(lines.length, 17);
  const long = await makeRepo("long", { "a.txt": "a" });
  for (const at of [2, 1]) result(long, at, [step(600, { component: "app".repeat(5000) })], { key: "a" });
  assert.ok((await checks(long, "--spent")).text.split("\n").every((l) => l.length < 300));
  assert.match(lines[1], /^odd name \[31m test .* a b$/);
  assert.ok(lines[2].length < 200, lines[2]);
  assert.equal(lines[16], "and 6 more steps: 21 min");
});

test("spent wrong days are wrong usage, and only --spent needs a repo", async () => {
  const repo = await makeRepo("spent", { "a.txt": "a" });
  for (const args of [["--spent", "0"], ["--spent", "x"], ["--spent", "91"], ["--spent", "1.5"], ["--spent", "3", "4"], ["3"]]) assert.equal((await checks(repo, ...args)).code, 2, args.join(" "));
  assert.equal((await checks(emptyRepo(), "--spent")).code, 2);
  assert.equal((await checks(emptyRepo())).code, 0);
});

test("spent AC15 factory doctor names what ran again unchanged, but not when it is little or only a --full check's", async () => {
  /** @param {(repo: string) => void} fill */
  const hints = async (fill) => {
    const repo = await makeRepo("spent", { "factory/project.json": JSON.stringify({ version: 1, components: { app: { paths: ["src/**"], test: "cargo test", queue: { test: "long" } } } }) });
    fill(repo);
    const c = fakeCtx({ cwd: repo });
    await main(["doctor", "--json"], c);
    return lastJson(c).hints.filter((/** @type {string} */ h) => /--spent/.test(h));
  };
  const again = (/** @type {string} */ repo, full = false) => { for (let i = 0; i < 5; i++) result(repo, 2 - i / 10, [step(1500)], { key: "a", full }); };
  assert.deepEqual(await hints((r) => { again(r); }), ["hint: in the last 7 days checks ran 100 min again on files that were green before. factory checks --spent shows where the check time went"]);
  assert.deepEqual(await hints((r) => again(r, true)), []);
  assert.deepEqual(await hints((r) => { for (const at of [2, 1]) result(r, at, [step(1500)], { key: "a" }); }), [], "25 min");
});

test("count AC11 a UI step shows the number of tests of its newest whole run; a made-up number shows nothing", async () => {
  const e2e = { component: "ui", kind: "e2e", command: "pnpm e2e" }, repo = await makeRepo("counted", { "a.txt": "a\n" });
  result(repo, 3, [step(1200, { ...e2e, tests: 2000 })]);
  result(repo, 2, [step(1200, { ...e2e, tests: 2908 })]);
  result(repo, 1, [step(0, { ...e2e, cut: { task: "t1-a", key: "k" } }), step(60, { tests: -4 })]);
  assert.deepEqual((await spent(repo)).steps.map((s) => s.tests), [2908, undefined]);
  const c = fakeCtx({ cwd: repo });
  assert.equal(await main(["checks", "--spent"], c), 0);
  assert.match(c.output.join("\n"), /^ui e2e .* median 20 min, 2908 tests +pnpm e2e$/m);
});
