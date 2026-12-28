// factory checks: what runs, what waits and what finished runs left running on this machine, over all projects.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { filesBelow } from "../src/files.js";
import { leftovers } from "../src/leftovers.js";
import { checksLine, machineChecks } from "../src/running-checks.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { writeFiles } from "./helpers/git-repo.js";
import { lastJson } from "./helpers/job-setup.js";

/** fakeCtx's time. */
const NOW = Date.parse("2026-12-10T12:00:00Z");
const MIN = 60_000;
/** Epoch ms, that many minutes before now. @param {number} minutes */
const ago = (minutes) => NOW - minutes * MIN;
/** Above every pid Linux and macOS give out. */
const DEAD = 2 ** 30;
/** @typedef {{pid?: number, project?: string, job?: string, task?: string|null, run?: string, step?: object, minutes?: number|null}} Who */

/** Writes the result a run ends with. @param {string} run */
const finish = (run) => { writeFileSync(`${run}.json`, "{}"); return run; };

/** A machine with two projects and no slot taken. The folder the command runs in is no repo. */
function machine() {
  const root = mkdtempSync(join(tmpdir(), "fx-checks-")), home = join(root, "home");
  mkdirSync(home);
  const [harness, vault] = ["holiday-manager", "demo-vault"].map((name) => join(root, name));
  /** What an owner and a wait entry both have. Without `step` there is no `work`, as from an older CLI. @param {Who} who */
  const file = ({ pid = process.pid, run = "/r/factory/jobs/x/check-1", step, minutes = 20, ...who }) => ({ pid, ...who, ...(step ? { work: { run, step, minutes } } : {}) });
  let waiters = 0;
  return {
    home, harness, vault,
    ctx: (/** @type {Partial<Parameters<typeof fakeCtx>[0]>} */ over = {}) => fakeCtx({ cwd: home, ...over }),
    /** @param {string} slot `<pool>/<n>` @param {number} since epoch ms @param {Who & {runSince?: string}} who */
    holds: (slot, since, who) => writeFiles(join(home, ".cache/factory/slots", slot), { "owner.json": JSON.stringify({ since: new Date(since).toISOString(), ...file(who) }) }),
    /** @param {string} pool @param {number} queued epoch ms @param {Who & {rank?: number, waited?: number}} who */
    waits: (pool, queued, who) => writeFiles(join(home, ".cache/factory/slots", pool, ".wait"), { [`a${++waiters}.json`]: JSON.stringify({ since: queued, queued, ...file(who) }) }),
    /** A run's log that last changed `minutes` ago; returns the run. @param {string} repo @param {string} job @param {string} name @param {number} minutes */
    log(repo, job, name, minutes) {
      const run = join(repo, "factory/jobs", job, name);
      writeFiles(repo, { [`factory/jobs/${job}/${name}.log`]: "" });
      utimesSync(`${run}.log`, ago(minutes) / 1000, ago(minutes) / 1000);
      return run;
    },
  };
}
const UI = { component: "ui", kind: "e2e", command: "pnpm e2e" };
const BACKEND = { component: "backend", kind: "test", command: "pytest" };
const TEST = { component: null, kind: "factory test", command: "pytest -k import" };
const LIVE = { component: null, kind: "live", command: "node live.mjs" };

/** Green results of a step, one check of an old job each. @param {string} repo @param {object} step @param {number[]} seconds @param {string} [job] */
const results = (repo, step, seconds, job = "080-old") => writeFiles(repo, Object.fromEntries(seconds.map((s, i) =>
  [`factory/jobs/${job}/check-${i + 1}.json`, JSON.stringify({ steps: [{ ...step, code: 0, seconds: s }] })])));

/** @param {ReturnType<typeof fakeCtx>} c */
const text = async (c) => { assert.equal(await main(["checks"], c), 0); return c.output.join("\n"); };
/** @param {ReturnType<typeof fakeCtx>} c */
const json = async (c) => { assert.equal(await main(["checks", "--json"], c), 0); return lastJson(c); };

/** What AC 20 asks for: two projects, every kind of holder, one waiter, and dead ones. */
function busy() {
  const m = machine();
  results(m.harness, UI, [90, 120, 600]);
  results(m.vault, BACKEND, [40]);
  // No result file knows a usual time of these two, whatever stands in it.
  results(m.vault, TEST, [60, 60], "081-odd");
  m.holds("check-mid/0", ago(3), { project: m.harness, job: "089-workflow-gaps", task: "t1", step: UI });
  m.holds("check-mid/1", ago(6), { project: m.vault, job: "091-search-per-mcp", task: null, step: TEST });
  m.holds("app/0", NOW - 40_000, { project: m.vault, job: "093-b", task: null, step: LIVE, minutes: null });
  m.holds("check/0", ago(25), { project: "/p/TrailerHub", job: "051-x", task: null });
  m.holds("check/1", ago(90), { pid: DEAD, project: m.vault, job: "070-dead", task: null, step: BACKEND });
  m.waits("check", ago(12), { project: m.vault, job: "092-agents", task: "t2", step: BACKEND, minutes: 30 });
  m.waits("check", ago(80), { pid: DEAD, project: m.vault, job: "070-dead", task: null, step: BACKEND });
  return m;
}

test("the slots of two projects: who runs and who waits, longest first, with the usual time and the limit (AC 20)", async () => {
  const m = busy();
  // Without the step's command, which may hold a password.
  const work = (/** @type {{component: string|null, kind: string}} */ { component, kind }, /** @type {number|null} */ minutes) =>
    ({ run: "/r/factory/jobs/x/check-1", step: { component, kind }, minutes });
  assert.deepEqual(await json(m.ctx()), {
    line: "checks: 4 running, 1 waiting, longest 25 min",
    running: [
      { project: "/p/TrailerHub", job: "051-x", task: null, queue: "long", work: null, since: ago(25), seconds: 1500, usual: null, fill: false },
      { project: m.vault, job: "091-search-per-mcp", task: null, queue: "mid", work: work(TEST, 20), since: ago(6), seconds: 360, usual: null, fill: false },
      { project: m.harness, job: "089-workflow-gaps", task: "t1", queue: "mid", work: work(UI, 20), since: ago(3), seconds: 180, usual: 120, fill: false },
      { project: m.vault, job: "093-b", task: null, queue: "app", work: work(LIVE, null), since: NOW - 40_000, seconds: 40, usual: null, fill: false },
    ],
    waiting: [{ project: m.vault, job: "092-agents", task: "t2", queue: "long", work: work(BACKEND, 30), since: ago(12), seconds: 720, usual: 40, fill: false }],
    leftovers: [],
  });
});

test("the same as text, in columns", async () => {
  const m = busy();
  const run = finish(m.log(m.vault, "091-search-per-mcp", "check-t1-3", 14));
  assert.equal(await text(m.ctx({ processes: [{ pid: 2145309, run, command: "node vite.js" }] })), `
runs   TrailerHub 051-x                      step not known (older factory)  long  25 min
runs   demo-vault 091-search-per-mcp         factory test                    mid   6 min (limit 20)
runs   holiday-manager 089-workflow-gaps/t1  ui e2e                          mid   3 min (usually 2, limit 20)
runs   demo-vault 093-b                      live                            app   40 s
waits  demo-vault 092-agents/t2              backend test                    long  12 min
left   demo-vault 091-search-per-mcp         check-t1-3                      pid 2145309 (node vite.js), ended 14 min ago
checks: 4 running, 1 waiting, longest 25 min`.slice(1));
});

test("a time under one minute is told in seconds, and then the next one says its unit", async () => {
  const m = machine();
  const gate = { component: null, kind: "gate", command: "pnpm lint" };
  results(m.harness, gate, [35.4]);
  m.holds("check-short/0", ago(2), { project: m.harness, job: "001-a", step: gate, minutes: 10 });
  m.holds("check-short/1", NOW - 59_900, { project: m.harness, job: "002-b", step: gate, minutes: 10 });
  m.holds("check-short/2", NOW - 5_000, { project: m.harness, job: "003-c", step: TEST, minutes: 10 });
  assert.equal(await text(m.ctx()), `
runs  holiday-manager 001-a  repo gate     short  2 min (usually 35 s, limit 10 min)
runs  holiday-manager 002-b  repo gate     short  59 s (usually 35 s, limit 10 min)
runs  holiday-manager 003-c  factory test  short  5 s (limit 10 min)
checks: 3 running, 0 waiting, longest 2 min`.slice(1));
});

test("nothing runs or waits: it says so; only a waiter: the line has no longest one", async () => {
  const m = machine();
  assert.equal(await text(m.ctx()), "no check runs or waits");
  assert.deepEqual(await json(m.ctx()), { line: null, running: [], waiting: [], leftovers: [] });
  assert.equal(checksLine({ running: [], waiting: [] }), null);
  m.waits("check-mid", ago(5), { project: m.vault, job: "001-a", step: UI });
  assert.equal(await text(m.ctx()), "waits  demo-vault 001-a  ui e2e  mid  5 min\nchecks: 0 running, 1 waiting");
});

test("it only looks: every file stays, also those of dead ones, and no program is started", async () => {
  const m = busy();
  const files = async () => (await filesBelow(m.home)).sort();
  const before = await files();
  assert.ok(before.length >= 7, `${before.length}`);
  const c = m.ctx();
  await text(c);
  assert.deepEqual([await files(), c.calls], [before, []]);
});

test("the second run of a red step has its own start", async () => {
  const m = machine();
  m.holds("check/0", ago(30), { project: m.vault, job: "001-a", step: BACKEND, minutes: 30, runSince: new Date(ago(4)).toISOString() });
  const [entry] = (await json(m.ctx())).running;
  assert.deepEqual([entry.since, entry.seconds], [ago(4), 240]);
});

test("a fill job is marked as long as it waits as one", async () => {
  const m = machine();
  // Its rank rests on the real time, not on ctx's.
  m.waits("check", Date.now(), { project: m.vault, job: "001-a", step: BACKEND, rank: 3, waited: 0 });
  m.waits("check", Date.now() - 61 * MIN, { project: m.vault, job: "002-b", step: BACKEND, rank: 3, waited: 0 });
  assert.deepEqual((await machineChecks(m.ctx(), { usual: false })).waiting.map((w) => [w.job, w.fill]), [["002-b", false], ["001-a", true]]);
});

test("what an older factory or somebody else wrote is shown as far as it goes", async () => {
  const m = machine();
  m.holds("check/0", ago(-5), { job: "001-later", task: null }); // its time is in the future
  m.holds("check/1", ago(9), { job: "002-broken", task: null, runSince: "soon" });
  writeFiles(join(m.home, ".cache/factory/slots/check/2"), { "owner.json": JSON.stringify({ pid: process.pid, job: "003-no-time" }) });
  writeFiles(join(m.home, ".cache/factory/slots/check/3"), { "owner.json": "{" });
  m.waits("check", ago(2), { project: m.vault }); // a wait entry of 0.31.0 to 0.33.1 names no job
  m.waits("check", ago(1), {});
  assert.equal(await text(m.ctx()), `
runs   002-broken   step not known (older factory)  long  9 min
runs   003-no-time  step not known (older factory)  long  0 s
runs   001-later    step not known (older factory)  long  0 s
waits  demo-vault   step not known (older factory)  long  2 min
waits  ?            step not known (older factory)  long  1 min
checks: 3 running, 2 waiting, longest 9 min`.slice(1));
});

test("a job and a task that are no text are left out", async () => {
  const m = machine();
  const other = { job: { toString: null }, task: { a: 1 }, pid: process.pid, project: m.vault };
  writeFiles(join(m.home, ".cache/factory/slots/check"), {
    "0/owner.json": JSON.stringify({ ...other, since: new Date(ago(3)).toISOString() }),
    ".wait/a1.json": JSON.stringify({ ...other, since: ago(2), queued: ago(2) }),
  });
  assert.equal(await text(m.ctx()), `
runs   demo-vault  step not known (older factory)  long  3 min
waits  demo-vault  step not known (older factory)  long  2 min
checks: 1 running, 1 waiting, longest 3 min`.slice(1));
  const { running, waiting } = await json(m.ctx());
  assert.deepEqual([...running, ...waiting].map((e) => [e.job, e.task]), [["", null], ["", null]]);
});

test("a project folder that is gone has no usual times; without `usual` nobody asks for them", async () => {
  const m = machine();
  results(m.harness, UI, [120]);
  m.holds("check/0", ago(2), { project: join(m.home, "gone"), job: "001-a", step: UI });
  m.holds("check/1", ago(1), { project: m.harness, job: "002-b", step: UI });
  const usual = async (/** @type {boolean} */ asked) => (await machineChecks(m.ctx(), { usual: asked })).running.map((r) => r.usual);
  assert.deepEqual([await usual(true), await usual(false)], [[null, 120], [null, null]]);
});

test("a run that ended 10 minutes ago or more and still has processes is left over, one that runs or waits never", async () => {
  const m = machine();
  const [old, limit, fresh, later] = /** @type {const} */ ([["check-t1-3", 14], ["live-2", 10], ["check-4", 9.9], ["check-6", -3]])
    .map(([name, minutes]) => finish(m.log(m.vault, "091-w", name, minutes)));
  // Long enough to be left over without a result too, if no holder and no waiter named them.
  const holds = m.log(m.vault, "091-w", "check-5", 45), waits = m.log(m.harness, "089-x", "test-t1-1", 40);
  const gone = join(m.vault, "factory/jobs/070-merged/check-2");
  m.holds("check/0", ago(45), { project: m.vault, job: "091-w", step: BACKEND, run: holds });
  m.waits("check", ago(40), { project: m.harness, job: "089-x", task: "t1", step: TEST, run: waits });
  const processes = [old, limit, fresh, holds, waits, later, gone].map((run, i) => ({ pid: 100 + i, run, command: `sleep ${i}` }));
  const left = (await json(m.ctx({ processes }))).leftovers;
  assert.deepEqual(left, [
    { run: old, repo: m.vault, job: "091-w", name: "check-t1-3", processes: [{ pid: 100, command: "sleep 0" }], minutes: 14 },
    { run: limit, repo: m.vault, job: "091-w", name: "live-2", processes: [{ pid: 101, command: "sleep 1" }], minutes: 10 },
    { run: gone, repo: m.vault, job: "070-merged", name: "check-2", processes: [{ pid: 106, command: "sleep 6" }], minutes: null },
  ]);
  assert.match(await text(m.ctx({ processes })), /^left   demo-vault 070-merged     check-2       pid 106 \(sleep 6\), has ended$/m);
});

test("without a result the run may still be in a setup step, which holds no slot: it is left over only after 30 minutes", async () => {
  const m = machine();
  const log = (/** @type {string} */ name, /** @type {number} */ minutes) => m.log(m.vault, "091-w", name, minutes);
  const ended = finish(log("check-1", 14)), silent = log("check-2", 14), almost = log("check-3", 29.9), limit = log("check-4", 30), old = log("check-5", 31);
  const linked = log("check-6", 14);
  symlinkSync(`${ended}.json`, `${linked}.json`);
  const processes = [ended, silent, almost, limit, old, linked].map((run, i) => ({ pid: 100 + i, run, command: "x" }));
  const left = await leftovers(m.ctx({ processes }), { running: [], waiting: [] });
  assert.deepEqual(left.map((l) => [l.name, l.minutes]), [["check-1", 14], ["check-4", 30], ["check-5", 31]]);
});

test("the processes of one run are one entry; the text names three of them", async () => {
  const m = machine();
  const run = finish(m.log(m.vault, "091-w", "check-1", 20));
  const processes = [15, 11, 13, 12, 14].map((pid) => ({ pid, run, command: "" + pid }));
  const left = await leftovers(m.ctx({ processes }), { running: [], waiting: [] });
  assert.deepEqual(left.map((l) => l.processes.map((p) => p.pid)), [[11, 12, 13, 14, 15]]);
  assert.equal(await text(m.ctx({ processes })),
    "left  demo-vault 091-w  check-1  pid 11 (11), pid 12 (12), pid 13 (13) and 2 more, ended 20 min ago\nno check runs or waits");
});

test("a FACTORY_RUN that is no path of a run is no leftover, and a log that is a link is not followed", async () => {
  const m = machine();
  const run = finish(m.log(m.vault, "091-w", "check-1", 1)), link = join(m.vault, "factory/jobs/091-w/check-2");
  symlinkSync(`${run}.log`, `${link}.log`);
  const wrong = ["1", "check-1", "vault/factory/jobs/091-w/check-1", "/factory/jobs/x", "/p/factory/jobs/091-w", "/p/factory/jobs/091-w/check-1/", "/p/factory/jobs/../x",
    "/p/factory/jobs/091-w/sub/check-1", "/p/../q/factory/jobs/091-w/check-1", "/p/jobs/091-w/check-1"];
  const processes = [...wrong, run, link].map((r, i) => ({ pid: 100 + i, run: r, command: "x" }));
  const left = await leftovers(m.ctx({ processes }), { running: [], waiting: [] });
  assert.deepEqual(left.map((l) => [l.run, l.minutes]), [[link, null]]);
});

test("text from slot files and processes is one line without control characters, and a cell but the last has at most 60 of them", async () => {
  const m = machine();
  const run = finish(m.log(m.vault, "091-w", "check-1", 20));
  m.holds("check/0", ago(3), { project: m.vault, job: "001-a\u001b[31m\nchecks: 9 running", step: { component: "ui\r", kind: "e2e", command: "x" }, minutes: 30 });
  assert.deepEqual((await text(m.ctx({ processes: [{ pid: 11, run, command: "sh\n\techo\u0000 \u009b" }] }))).split("\n"), ["runs  demo-vault 001-a [31m checks: 9 running  ui  e2e  long  3 min (limit 30)",
    "left  demo-vault 091-w                         check-1  pid 11 (sh echo), ended 20 min ago", "checks: 1 running, 0 waiting, longest 3 min"]);
  const long = (/** @type {number} */ n) => "x".repeat(n);
  m.holds("check/0", ago(3), { project: m.vault, job: long(50), step: { component: long(57), kind: "e2e", command: "x" }, minutes: 30 });
  assert.equal(await text(m.ctx()), `runs  demo-vault ${long(48)}…  ${long(57)} e…  long  3 min (limit 30)\nchecks: 1 running, 0 waiting, longest 3 min`);
  m.holds("check/0", ago(3), { project: m.vault, job: long(49), step: { component: long(56), kind: "e2e", command: "x" }, minutes: 30 });
  assert.equal(await text(m.ctx()), `runs  demo-vault ${long(49)}  ${long(56)} e2e  long  3 min (limit 30)\nchecks: 1 running, 0 waiting, longest 3 min`);
});

test("a command line is the program and its first argument, up to the first option or value: it may hold a password", async () => {
  const m = machine();
  const run = finish(m.log(m.vault, "091-w", "check-1", 20));
  const name = "y".repeat(90);
  for (const [command, short] of [
    ["node /a/b/vite.js --port 1", "node …/vite.js"],
    ["/usr/bin/node /home/me/my-app/node_modules/vite/bin/vite.js build", "…/node …/vite.js"],
    ["node server.js --db postgres://u:p@h/d", "node server.js"],
    ["node scripts/dev.js secret", "node scripts/dev.js"],
    ["env TOKEN=x prog", "env"],
    ["psql postgres://u:p@h/d", "psql"],
    ["curl user:secret@host/x", "curl"],
    ["user:secret@host/x", "?"],
    ["pnpm test:unit", "pnpm test:unit"], // no `@` behind the `:`
    ["npx @playwright/test", "npx @playwright/test"],
    ["curl -H token", "curl"],
    ["sleep 300", "sleep 300"],
    ["pnpm  exec\nvite", "pnpm exec"],
    ["-bash", "-bash"], // a login shell
    ["TOKEN=x", "?"],
    ["", "?"],
    [`node ${name}`, `node ${"y".repeat(74)}…`],
  ]) {
    const { leftovers: [left] } = await json(m.ctx({ processes: [{ pid: 11, run, command }] }));
    assert.deepEqual(left.processes, [{ pid: 11, command: short }], command);
    assert.ok(short.length <= 80);
  }
});
