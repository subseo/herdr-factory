import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { validateConfig } from "../src/config.js";
import { createCtx } from "../src/ctx.js";
import { memoryHold, placeOf, POOLS } from "../src/queues.js";
import { fakeCtx } from "./helpers/fake-ctx.js";

const config = validateConfig({ version: 1, queues: { short: { slots: 3, minutes: 5 } },
  components: { a: { paths: ["a/**"], queue: { gate: "mid", test: "short" } } } });

test("placeOf: the repo gate is short", () => {
  assert.deepEqual(placeOf(config, { component: null, kind: "gate" }), { queue: "short", slots: 3, minutes: 5 });
});

test("placeOf: setup takes no slot and has the minutes of mid", () => {
  assert.deepEqual(placeOf(config, { component: "a", kind: "setup" }), { queue: null, slots: 0, minutes: 20 });
});

test("placeOf: a component's gate, test and e2e go to its queues", () => {
  assert.deepEqual(placeOf(config, { component: "a", kind: "gate" }), { queue: "mid", slots: 2, minutes: 20 });
  assert.deepEqual(placeOf(config, { component: "a", kind: "test" }), { queue: "short", slots: 3, minutes: 5 });
  assert.deepEqual(placeOf(config, { component: "a", kind: "e2e" }), { queue: "long", slots: 2, minutes: 30 });
});

test("placeOf: a component the config does not have gets the default queues", () => {
  for (const component of ["new", "constructor"]) {
    assert.equal(placeOf(config, { component, kind: "gate" }).queue, "short");
    assert.equal(placeOf(config, { component, kind: "test" }).queue, "long");
    assert.equal(placeOf(config, { component, kind: "e2e" }).queue, "long");
  }
});

test("long uses the pool of older CLIs", () => {
  assert.deepEqual(POOLS, { short: "check-short", mid: "check-mid", long: "check" });
});

/** A ctx whose home has one holder in `pool`: another process that runs, unless `pid` says which.
 *  @param {number|null} freeGb @param {string} [pool] @param {number} [pid] */
function memoryCtx(freeGb, pool, pid = process.ppid) {
  const home = mkdtempSync(join(tmpdir(), "fx-queues-"));
  if (pool) {
    const slot = join(home, ".cache/factory/slots", pool, "0");
    mkdirSync(slot, { recursive: true });
    writeFileSync(join(slot, "owner.json"), JSON.stringify({ pid, job: "002-other", task: null, project: "/p", since: "" }));
  }
  return fakeCtx({ cwd: home, freeGb });
}

test("memoryHold: too little free memory while a mid or long step runs", async () => {
  assert.equal(await memoryHold(memoryCtx(5, "check-mid"), 8), "5 GB of 8 GB");
  assert.equal(await memoryHold(memoryCtx(5, "check"), 8), "5 GB of 8 GB");
  assert.equal(await memoryHold(memoryCtx(7.99, "check"), 8), "7 GB of 8 GB");
});

test("memoryHold: no wait when no mid or long step runs", async () => {
  assert.equal(await memoryHold(memoryCtx(5), 8), null);
  assert.equal(await memoryHold(memoryCtx(5, "check-short"), 8), null);
  assert.equal(await memoryHold(memoryCtx(5, "check-mid", 2 ** 30), 8), null); // a dead holder: no system gives out this pid
});

test("memoryHold: a slot of this process does not count, the check would wait for itself", async () => {
  assert.equal(await memoryHold(memoryCtx(5, "check", process.pid), 8), null);
});

test("memoryHold: no wait with enough memory, without a value and when switched off", async () => {
  assert.equal(await memoryHold(memoryCtx(9, "check-mid"), 8), null);
  assert.equal(await memoryHold(memoryCtx(8, "check-mid"), 8), null);
  assert.equal(await memoryHold(memoryCtx(null, "check-mid"), 8), null);
  assert.equal(await memoryHold(memoryCtx(5, "check-mid"), 0), null);
});

test("freeGb: the machine's available memory in GB, null without /proc/meminfo; a test's ctx never reads it", async () => {
  const free = await createCtx().freeGb();
  if (existsSync("/proc/meminfo")) assert.ok(free !== null && free > 0 && free <= totalmem() / 1024 ** 3, `${free} GB`);
  else assert.equal(free, null);
  assert.equal(await fakeCtx({ cwd: "/" }).freeGb(), null);
  assert.equal(await fakeCtx({ cwd: "/", freeGb: 5 }).freeGb(), 5);
  let left = 3;
  const c = fakeCtx({ cwd: "/", freeGb: () => left-- });
  assert.deepEqual([await c.freeGb(), await c.freeGb()], [3, 2]);
});
