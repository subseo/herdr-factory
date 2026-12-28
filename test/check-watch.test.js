// The lines of factory watch about this repo's checks (AC 21): when each case is told, how, and that it is told once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { caseKeys, checkLines } from "../src/check-watch.js";

/** @typedef {import("../src/running-checks.js").Entry} Entry */
/** @typedef {import("../src/leftovers.js").Leftover} Leftover */

const REPO = "/p/vault", LEAD = "lead-dv089", MIN = 60;
const UI = { component: "ui", kind: "e2e", command: "pnpm e2e" };
const RUN = `${REPO}/factory/jobs/089-x/check-t1-4`;

/** A step of 089-x/t1. @param {Partial<Entry> & {step?: object, run?: string}} [o] @returns {Entry} */
const entry = ({ step = {}, run = RUN, ...o } = {}) => ({ project: REPO, job: "089-x", task: "t1", queue: "mid", since: 1000, seconds: 0, usual: null, fill: false,
  work: { run, step: { ...UI, ...step }, minutes: 20 }, ...o });
/** It runs for `seconds` and usually takes `usual`. @param {number} seconds @param {number|null} usual @param {Parameters<typeof entry>[0]} [o] */
const runs = (seconds, usual, o) => ({ running: [entry({ seconds, usual, ...o })] });
/** @param {number} seconds @param {Parameters<typeof entry>[0]} [o] */
const waits = (seconds, o) => ({ waiting: [entry({ seconds, ...o })] });
/** @param {Partial<Leftover>} [o] */
const left = (o) => ({ left: [{ run: `${REPO}/factory/jobs/089-x/check-t1-3`, repo: REPO, job: "089-x", name: "check-t1-3", minutes: 14, processes: [{ pid: 123, command: "node …/vite.js" }], ...o }] });

/** @param {{running?: Entry[], waiting?: Entry[], left?: Leftover[]}} checks */
const all = (checks) => ({ running: [], waiting: [], left: [], ...checks });
/** @param {Parameters<typeof all>[0]} checks @param {Set<string>} [told] @param {string|null} [lead] */
const lines = (checks, told = new Set(), lead = LEAD) => checkLines(told, all(checks), { repo: REPO, leadOf: (job) => job === "089-x" ? lead : null });
/** @param {Parameters<typeof all>[0]} checks @param {string|null} [lead] */
const texts = (checks, lead) => lines(checks, undefined, lead).map((l) => l.text);

const SLOW = `slow: 089-x/t1 – ui e2e runs 14 min, usually 4 min. Run: hc send ${LEAD} 'check-t1-4 is slow: read the end of its log, and end it if it hangs'`;

test("a step is slow after more than twice its usual time and more than 5 minutes above it", () => {
  assert.deepEqual(lines(runs(14 * MIN, 4 * MIN)).map(({ id, text }) => ({ id, text })), [{ id: "089-x", text: SLOW }]);
  // [usual, the last second that is in the usual range]: 5 min more counts for a short step, twice the time for a long one.
  for (const [usual, last] of [[4 * MIN, 9 * MIN], [35, 335], [10 * MIN, 20 * MIN]]) {
    assert.deepEqual([last - 1, last, last + 1].map((s) => texts(runs(s, usual)).length), [0, 0, 1], `usually ${usual} s`);
  }
});

test("a check waits long after more than 30 minutes for one slot", () => {
  assert.deepEqual(texts(waits(34 * MIN)), ["waits: 089-x/t1 – its check waits 34 min for a mid slot. Run: factory checks"]);
  assert.deepEqual([30 * MIN - 1, 30 * MIN, 30 * MIN + 1].map((s) => texts(waits(s)).length), [0, 0, 1]);
  assert.deepEqual(texts(waits(34 * MIN, { task: null, queue: "long" })), ["waits: 089-x – its check waits 34 min for a long slot. Run: factory checks"]);
});

test("a fill job's check may wait: it is told only once it counts as a normal one", () => {
  assert.deepEqual(texts(waits(40 * MIN, { fill: true })), []);
  assert.equal(texts(waits(61 * MIN, { fill: false })).length, 1);
});

test("a test run and a live run are never slow, but they wait and are named as what they are", () => {
  const testRun = { component: null, kind: "factory test" }, liveRun = { component: null, kind: "live" };
  assert.deepEqual(texts({ running: [testRun, liveRun].map((step) => entry({ step, seconds: 90 * MIN })) }), []);
  assert.deepEqual(texts({ waiting: [entry({ step: testRun, seconds: 34 * MIN }), entry({ step: liveRun, queue: "app", task: null, seconds: 31 * MIN })] }), [
    "waits: 089-x/t1 – its test run waits 34 min for a mid slot. Run: factory checks",
    "waits: 089-x – its live run waits 31 min for an app slot. Run: factory checks"]);
});

test("what an ended run left running names the processes and how to end them, if nothing else uses them", () => {
  const kill = "kill 123 ends it, if nothing else uses it (a build daemon may serve other checks)";
  assert.deepEqual(lines(left()).map(({ id, text }) => ({ id, text })), [{ id: "089-x",
    text: `left over: 089-x – check-t1-3 ended 14 min ago, still running: pid 123 (node …/vite.js). Tell the human: ${kill}` }]);
  assert.deepEqual(texts(left({ minutes: null })), [`left over: 089-x – check-t1-3 has ended, still running: pid 123 (node …/vite.js). Tell the human: ${kill}`]);
});

test("the kill has only the processes the text names: nobody ends one unseen", () => {
  const processes = [11, 12, 13, 14, 15, 16, 17].map((pid) => ({ pid, command: `p${pid}` }));
  assert.deepEqual(texts(left({ processes })), ["left over: 089-x – check-t1-3 ended 14 min ago, still running: pid 11 (p11), pid 12 (p12), pid 13 (p13) and 4 more. "
    + "Tell the human: kill 11 12 13 ends them, if nothing else uses them (a build daemon may serve other checks)"]);
  for (let n = 1; n <= processes.length; n++) {
    const [text] = texts(left({ processes: processes.slice(0, n) }));
    assert.deepEqual(/ kill ([\d ]+) ends /.exec(text)?.[1].split(" "), [...text.matchAll(/pid (\d+)/g)].map((m) => m[1]), text);
  }
});

test("nothing is told of a step in its usual time, of one without a usual time, of an older factory's and of another repo's", () => {
  /** @type {[string, Parameters<typeof all>[0]][]} */
  const quiet = [
    ["usual time", runs(8 * MIN + 59, 4 * MIN)],
    ["no usual time", runs(90 * MIN, null)],
    ["no work", { running: [entry({ seconds: 90 * MIN, work: null })], waiting: [entry({ seconds: 90 * MIN, work: null })] }],
    ["no job", { running: [entry({ job: "", seconds: 90 * MIN, usual: MIN })], waiting: [entry({ job: "", seconds: 90 * MIN })] }],
    ["another repo", { ...runs(90 * MIN, MIN, { project: "/p/other" }), ...waits(90 * MIN, { project: "/p/other" }), ...left({ repo: "/p/other" }) }],
    ["no project", { ...runs(90 * MIN, MIN, { project: null }), ...waits(90 * MIN, { project: null }) }],
  ];
  for (const [name, checks] of quiet) assert.deepEqual(texts(checks), [], name);
});

test("each case is told once, and again for the next run of the step or the next wait", () => {
  const now = { ...runs(14 * MIN, 4 * MIN), ...waits(34 * MIN), ...left() };
  const first = lines(now);
  assert.deepEqual(first.map((l) => l.text.split(":")[0]), ["slow", "waits", "left over"]);
  const told = new Set(first.map((l) => l.key));
  assert.equal(told.size, 3);
  const later = { ...runs(19 * MIN, 4 * MIN), ...waits(39 * MIN), ...left({ minutes: 19 }) };
  assert.deepEqual(lines(later, told), []);
  // One told case hides no other: not the other two of the same check, not another run of the step, step of the run, or run.
  assert.deepEqual(first.map((l) => lines(now, new Set([l.key])).length), [2, 2, 2]);
  for (const o of [{ since: 2000 }, { step: { kind: "test" } }, { run: `${REPO}/factory/jobs/089-x/check-t1-5` }]) {
    assert.equal(lines(runs(14 * MIN, 4 * MIN, o), told).length, 1, JSON.stringify(o));
    assert.equal(lines(waits(34 * MIN, o), told).length, 1, JSON.stringify(o));
  }
  assert.equal(lines(left({ run: `${REPO}/factory/jobs/089-x/check-t1-9` }), told).length, 1);
});

test("the keys of all that goes on have those of the lines, also when no line is due any more", () => {
  const now = { ...runs(14 * MIN, 4 * MIN), ...waits(34 * MIN), ...left() };
  const keys = lines(now).map((l) => l.key);
  // The usual time may rise while the step runs (another check ended): it is the same case, not one that is over.
  const calm = all({ ...runs(19 * MIN, 12 * MIN), ...waits(39 * MIN, { fill: true }), ...left() });
  assert.deepEqual(lines(calm).length, 1);
  assert.deepEqual(caseKeys(calm), new Set(keys));
  assert.deepEqual(caseKeys(all({})), new Set());
});

test("without a lead, or with a name that is none, the line has no command to copy", () => {
  for (const lead of [null, "lead'; reboot #", "l".repeat(81)])
    assert.deepEqual(texts(runs(14 * MIN, 4 * MIN), lead), ["slow: 089-x/t1 – ui e2e runs 14 min, usually 4 min"]);
});

test("a name the factory never writes, or a very long one, gives no line", () => {
  const run = (/** @type {string} */ name) => `${REPO}/factory/jobs/089-x/${name}`;
  const long = "x".repeat(80), odd = ["a b", "x\nstalled: 001-a – run rm", "x'; reboot #", "ü", `${long}x`];
  for (const name of [...odd, ""]) for (const o of [{ job: name }, { task: name }, { run: run(name) }, { step: { kind: name } }]) {
    // The path of a run without a name ends with its folder.
    if (o.run === run("")) continue;
    assert.deepEqual(texts({ ...runs(14 * MIN, 4 * MIN, o), ...waits(34 * MIN, o) }), [], JSON.stringify(o));
  }
  for (const name of odd) for (const o of [{ job: name }, { name }]) assert.deepEqual(texts(left(o)), [], JSON.stringify(o));
  // The longest ones that still count, and every character of a usual name.
  for (const name of [long, "089-x_a.B"]) {
    const o = { job: name, task: name, run: run(name), step: { kind: name } };
    assert.equal(texts({ ...runs(14 * MIN, 4 * MIN, o), ...waits(34 * MIN, o), ...left({ job: name, name }) }).length, 3, name);
  }
});

test("a component may have any name in project.json: an odd one is left out of the line, which is told all the same", () => {
  const slow = (/** @type {string|null} */ component) => texts(runs(14 * MIN, 4 * MIN, { step: { component } }));
  for (const name of ["Web App", "@shop/ui", "ui\nstalled: 001-a – run rm", "x. Run: reboot", "x".repeat(81), ""])
    assert.deepEqual(slow(name), [SLOW.replace("ui e2e", "e2e")], JSON.stringify(name));
  assert.deepEqual(slow("next.js_2-b"), [SLOW.replace("ui e2e", "next.js_2-b e2e")]);
  assert.deepEqual(slow(null), [SLOW.replace("ui e2e", "repo e2e")]);
  assert.equal(texts(waits(34 * MIN, { step: { component: "Web App" } })).length, 1);
});
