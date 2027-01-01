// src/vm-pool.js: who gets cores and memory for a VM, and when.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { createVm, sweepVms, vmHome } from "../src/vm.js";
import { withLock } from "../src/lock.js";
import { installMsb } from "./helpers/vm-setup.js";
import { machineShare, vmOfMachine, poolState, roomFor, sizeOf, takeRoom } from "../src/vm-pool.js";
import { validateConfig } from "../src/config.js";
import { makeRepo } from "./helpers/git-repo.js";
import { machineChecks } from "../src/running-checks.js";

const msb = installMsb();
const settings = (/** @type {string} */ home, /** @type {object} */ value) => {
  mkdirSync(join(home, ".config/factory"), { recursive: true });
  writeFileSync(join(home, ".config/factory/settings.json"), JSON.stringify(value));
};
/** @param {{cores?: number, memoryGb?: number, freeGb?: () => number|null, vm?: object}} [opts] */
function setup({ cores = 24, memoryGb = 62, freeGb, vm } = {}) {
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  if (vm) settings(home, { vm });
  const ctx = fakeCtx({ cwd: home, home, freeGb, machine: { cores, memoryGb, cpu: "Test CPU" } });
  // The line must move on while others wait. As in src/ctx.js the wait keeps the process alive (Node 22 ends the run without it), so a test ends every wait it began.
  ctx.sleep = () => new Promise((r) => { setTimeout(r, 1); });
  /** @param {string} job @param {import("../src/config.js").Size} size @param {object} [more] */
  const take = (job, size, more = {}) => takeRoom(ctx, { size, owner: { project: "/p", job, task: null, rank: 2, since: 1, ...more } });
  return { home, ctx, take };
}
/** Changes every holder, under the lock: who waits writes the same file. @param {ReturnType<typeof fakeCtx>} ctx @param {(holder: any) => void} change */
const editPool = (ctx, change) => withLock(join(vmHome(ctx), "pool.json.lock"), async () => {
  const file = join(vmHome(ctx), "pool.json"), pool = JSON.parse(readFileSync(file, "utf8"));
  pool.holders.forEach(change);
  writeFileSync(file, JSON.stringify(pool));
}, "locked");
/** Has it its room by now? @param {Promise<any>} wait */
async function state(wait) {
  let got = false;
  void wait.then(() => { got = true; });
  for (let i = 0; i < 60; i++) await new Promise((r) => { setTimeout(r, 2); });
  return got;
}

test("AC5 pool: two thirds of the cores and half of the memory, or what the settings say", async () => {
  for (const [cores, memoryGb, share] of /** @type {const} */ ([[24, 62.4, { cores: 16, memoryGb: 31 }], [8, 15.5, { cores: 5, memoryGb: 7 }], [4, 7.7, { cores: 2, memoryGb: 3 }], [1, 2, { cores: 1, memoryGb: 1 }]]))
    assert.deepEqual(await machineShare(setup({ cores, memoryGb }).ctx), share);
  assert.deepEqual(await machineShare(setup({ vm: { cores: 20 } }).ctx), { cores: 20, memoryGb: 31 });
  assert.deepEqual(await machineShare(setup({ vm: { cores: 99, memoryGb: 999 } }).ctx), { cores: 24, memoryGb: 62 }, "never more than there is");
  for (const vm of [{ cores: 0 }, { cores: "x" }, { memoryGb: -1 }, []]) await assert.rejects(machineShare(setup({ vm }).ctx), /settings\.json: vm/);
});

test("AC5 pool: a size is cut to what the machine gives", async () => {
  const at = async (/** @type {number} */ cores, /** @type {number} */ memoryGb, /** @type {import("../src/config.js").Size} */ size) => roomFor(size, await machineShare(setup({ cores, memoryGb }).ctx));
  assert.deepEqual(await at(24, 62, "small"), { size: "small", cores: 2, memoryGb: 4 });
  assert.deepEqual(await at(24, 62, "medium"), { size: "medium", cores: 4, memoryGb: 8 });
  assert.deepEqual(await at(24, 62, "large"), { size: "large", cores: 8, memoryGb: 12 });
  assert.deepEqual(await at(8, 16, "large"), { size: "large", cores: 5, memoryGb: 8 });
  assert.deepEqual(await at(4, 8, "medium"), { size: "medium", cores: 2, memoryGb: 4 });
});

test("pool: the size of a step is medium until the project says another", () => {
  const config = validateConfig({ version: 1, vm: { image: "x", buildSize: "medium" }, components: { a: { paths: ["a"], size: { test: "small" } } } });
  assert.equal(sizeOf(config, { component: "a", kind: "test" }), "small");
  assert.equal(sizeOf(config, { component: "a", kind: "e2e" }), "medium");
  assert.equal(sizeOf(config, { component: "constructor", kind: "test" }), "medium");
  assert.equal(sizeOf(config, { component: null, kind: "build" }), "medium", "the build VM has the project's own");
});

test("AC6 pool: never more than the share is out, and a room that comes back goes to the next", async () => {
  const { ctx, take } = setup();
  const one = await take("1", "large"), two = await take("2", "medium");
  assert.deepEqual([one.cores, one.memoryGb, one.waitedMs], [8, 12, 0]);
  const three = take("3", "medium");
  assert.equal(await state(three), false, "8 + 4 + 4 is over 14, and 2 stay for factory test");
  assert.deepEqual((await poolState(ctx)).waiting.map((w) => w.job), ["3"]);
  await two.release();
  await two.release();
  const third = await three;
  assert.deepEqual((await poolState(ctx)).running.map((r) => [r.job, r.cores]), [["1", 8], ["3", 4]]);
  await Promise.all([one, third].map((r) => r.release()));
  assert.deepEqual(await poolState(ctx), { running: [], waiting: [], left: [] });
});

test("AC6 pool: nobody overtakes the first in line, however small", async () => {
  const { take } = setup();
  const held = await Promise.all([take("1", "medium"), take("1", "medium"), take("1", "medium")]);
  const large = take("2", "large", { since: 2 }), small = take("3", "small", { since: 3 });
  assert.deepEqual([await state(large), await state(small)], [false, false]);
  await held[0].release();
  await held[1].release();
  await large;
  assert.equal(await state(small), true);
});

test("AC6 pool: merging first, then the project that holds less, then the older check, the runner last", async () => {
  const { take, ctx } = setup();
  const full = [await take("a", "large", { project: "/a" }), await take("a", "medium", { project: "/a" }), await take("b", "small", { project: "/b" })];
  /** @type {string[]} */
  const order = [];
  const wait = (/** @type {string} */ name, /** @type {object} */ more) => take(name, "large", more).then(async (r) => { order.push(name); await r.release(); });
  const all = [wait("runner", { project: "/c", rank: 4, since: 0 }), wait("a-old", { project: "/a", since: 1 }), wait("b-new", { project: "/b", since: 9 }), wait("b-old", { project: "/b", since: 5 }),
    wait("merging", { project: "/a", rank: 1, since: 99 })];
  // All of them have to be in line before the first one can go.
  while ((await poolState(ctx)).waiting.length < all.length) await new Promise((r) => { setTimeout(r, 5); });
  assert.equal(await state(Promise.race(all)), false);
  await full[0].release();
  await Promise.all(all);
  assert.deepEqual(order, ["merging", "b-old", "b-new", "a-old", "runner"]);
});

test("AC15c pool: factory test does not wait behind a check, and takes a small VM when no larger one fits", async () => {
  const { take, ctx } = setup();
  const held = await take("1", "large");
  await take("1", "medium");
  await take("1", "small");
  const waits = take("2", "medium");
  const quick = await takeRoom(ctx, { size: "medium", orSmall: true, quick: true, owner: { project: "/p", job: "3", task: null, rank: 2, since: 9 } });
  assert.deepEqual([quick.size, quick.cores], ["small", 2]);
  assert.equal(await state(waits), false);
  await held.release();
  await waits;
  const free = setup(), first = await takeRoom(free.ctx, { size: "medium", orSmall: true, quick: true, owner: { project: "/p", job: "3", task: null, rank: 2, since: 9 } });
  assert.equal(first.size, "medium");
});

test("AC6 pool: a dead holder and a dead waiter lose their place", async () => {
  const { home, ctx, take } = setup();
  const live = await take("1", "large");
  const file = join(home, ".cache/factory/vm/pool.json"), pool = JSON.parse(readFileSync(file, "utf8"));
  const dead = { pid: 1, boot: "another boot", ns: null, start: null };
  pool.holders.push({ ...pool.holders[0], token: "dead", id: dead });
  pool.waiters.push({ ...pool.holders[0], token: "dead2", id: dead, rank: 1, since: 0, queued: 0, seen: 0 });
  // Of a process nobody can judge (a sandbox): it counts until its VM must be gone, or until it does not look any more.
  const foreign = { pid: 1, boot: null, ns: "another", start: null };
  pool.holders.push({ ...pool.holders[0], token: "old", id: foreign, until: Date.now() - 1 });
  pool.waiters.push({ ...pool.holders[0], token: "old2", id: foreign, rank: 1, since: 0, queued: 0, seen: Date.now() - 200_000 });
  writeFileSync(file, JSON.stringify(pool));
  assert.equal((await poolState(ctx)).running.length, 1);
  assert.equal((await take("2", "medium")).cores, 4);
  await live.release();
});

test("pool: a VM waits for memory the machine does not have now, unless no other one runs", async () => {
  let free = 5;
  const { take } = setup({ freeGb: () => free });
  const one = await take("1", "medium"), two = take("2", "medium");
  assert.equal(await state(two), false);
  free = 17;
  await two;
  await one.release();
});

test("pool: a broken file is an empty pool, and who waits is told once", async () => {
  const { home, ctx, take } = setup();
  mkdirSync(join(home, ".cache/factory/vm"), { recursive: true });
  writeFileSync(join(home, ".cache/factory/vm/pool.json"), "{");
  const one = await take("1", "large");
  await take("1", "medium");
  /** @type {string[][]} */
  const told = [];
  const wait = takeRoom(ctx, { size: "large", owner: { project: "/p", job: "2", task: null, rank: 2, since: 1 }, onWait: (holders) => { told.push(holders.map((h) => h.job)); } });
  assert.equal(await state(wait), false);
  await one.release();
  await wait;
  assert.deepEqual(told, [["1", "1"]]);
});

test("pool: factory checks shows the VMs that run and those that wait", async () => {
  const { ctx, take } = setup();
  ctx.now = () => new Date();
  const work = { run: "/p/factory/jobs/1/check-1", step: { component: "core", kind: "test", command: "x" }, minutes: 30 };
  const one = await take("1", "large", { work, task: "t1" }), two = take("2", "large", { work });
  await state(Promise.race([]));
  const { running, waiting } = await machineChecks(ctx, { usual: false });
  assert.deepEqual([...running, ...waiting].map((e) => [e.job, e.task, e.queue, e.cores, e.work?.step.component]), [["1", "t1", "vm", 8, "core"], ["2", null, "vm", 8, "core"]]);
  await one.release();
  await (await two).release();
});

test("AC6 pool: a merging job first, then the check of a job, then those of tasks; the runner and a fill job wait in peace", async () => {
  const s = setup({ cores: 12, memoryGb: 32 }), first = await s.take("0", "large");
  const waits = [s.take("task", "large", { task: "t1", since: 1 }), s.take("job", "large", { since: 5 }), s.take("runner", "large", { rank: 4 }), s.take("fill", "large", { rank: 3 }), s.take("merge", "large", { rank: 1, since: 9 })];
  for (const w of waits) w.catch(() => {});
  while ((await poolState(s.ctx)).waiting.length < waits.length) await new Promise((r) => { setTimeout(r, 2); });
  assert.deepEqual((await poolState(s.ctx)).waiting.map((w) => w.job), ["merge", "job", "task", "fill", "runner"]);
  assert.deepEqual((await machineChecks(s.ctx, { usual: false })).waiting.filter((w) => w.fill).map((w) => w.job).sort(), ["fill", "runner"]);
  await first.release();
  for (const w of [waits[4], waits[1], waits[0], waits[3], waits[2]]) await (await w).release();
});

test("pool: how long a run takes begins again with its second run, and is compared with runs in VMs", async () => {
  const s = setup(), project = await makeRepo("p", { "a.txt": "a\n" }), step = { component: "core", kind: "test", command: "t" }, at = join(project, "factory/jobs/001-a");
  mkdirSync(at, { recursive: true });
  const result = (/** @type {number} */ n, /** @type {object} */ more) => writeFileSync(join(at, `check-${n}.json`), JSON.stringify({ steps: [{ ...step, code: 0, ...more }] }));
  result(1, { seconds: 10 });
  result(2, { seconds: 70, place: "vm", cores: 4 });
  const room = await s.take("001-a", "medium", { project, work: { run: "r", step, minutes: 5 } });
  const looks = async () => (await machineChecks(Object.assign(s.ctx, { now: () => new Date() }), { usual: true })).running[0];
  const one = await looks();
  assert.equal(one.usual, 70);
  await new Promise((r) => { setTimeout(r, 5); });
  await room.nextRun();
  assert.ok((await looks()).since > one.since);
  await room.release();
});

test("AC6 pool: the room of a killed command is given only when its VM is gone too", async () => {
  const s = setup({ cores: 12, memoryGb: 32 }), dead = { pid: 1, boot: "another boot", ns: null, start: null }, name = "fx-abcd1234-0123456789", src = join(s.home, "src");
  mkdirSync(src);
  const room = await s.take("1", "large");
  await createVm(s.ctx, { name, from: { image: "x", diskGb: 10 }, cores: 1, memoryGb: 1, minutes: 5, network: "off", src, objects: src });
  const pool = join(vmHome(s.ctx), "pool.json"), owner = join(vmHome(s.ctx), "vms", `${name}.json`), state = JSON.parse(readFileSync(pool, "utf8"));
  for (const h of state.holders) h.id = dead;
  writeFileSync(pool, JSON.stringify(state));
  writeFileSync(owner, JSON.stringify(dead));
  assert.deepEqual((await poolState(s.ctx)).running, []);
  const next = await s.take("2", "large");
  assert.deepEqual(msb.vms(), []);
  await next.release();
  await room.release();
});

test("AC6 pool: the room of a killed command stays taken while msb cannot remove its VM, and the waiter says so once", async () => {
  const s = setup({ cores: 18 }), dead = { pid: 1, boot: "another boot", ns: null, start: null }, name = "fx-abcd1234-0123456789", src = join(s.home, "src");
  mkdirSync(src);
  const room = await s.take("1", "large"), pool = join(vmHome(s.ctx), "pool.json");
  await createVm(s.ctx, { name, room: room.token, from: { image: "x", diskGb: 10 }, cores: 1, memoryGb: 1, minutes: 5, network: "off", src, objects: src });
  // Of another command that ended at the same time: its VM is gone, so its room is free.
  await s.take("3", "small");
  const edit = (/** @type {object} */ more) => editPool(s.ctx, (h) => Object.assign(h, { id: dead }, more));
  await edit({});
  writeFileSync(join(vmHome(s.ctx), "vms", `${name}.json`), JSON.stringify({ ...dead, room: room.token }));
  msb.fail("^rm");
  const end = new AbortController(), told = () => s.ctx.errors.filter((e) => e.includes(`msb rm -f ${name}`)).length;
  const next = takeRoom(s.ctx, { size: "large", owner: { project: "/p", job: "2", task: null, rank: 2, since: 1 }, signal: end.signal });
  try {
    // On a busy machine its first look takes longer than `state` waits.
    for (const until = Date.now() + 30_000; !told() && Date.now() < until;) await new Promise((r) => { setTimeout(r, 5); });
    assert.equal(await state(next), false);
    assert.equal(told(), 1);
    assert.deepEqual(JSON.parse(readFileSync(pool, "utf8")).holders.map((/** @type {any} */ h) => h.job), ["1"]);
    // At the end of its longest life the VM is gone by itself.
    await edit({ until: 1 });
    await (await next).release();
  } finally {
    // A red line above must not leave it waiting for ever: then the whole run never ends.
    end.abort();
    await next.catch(() => {});
    msb.fail("");
  }
  await room.release();
  await sweepVms(s.ctx);
});

test("AC1 the machine's settings: a key nobody knows is an error, and the free disk has a default", async () => {
  assert.equal((await vmOfMachine(setup().ctx)).minFreeDiskGb, 20);
  assert.equal((await vmOfMachine(setup({ vm: { minFreeDiskGb: 50 } }).ctx)).minFreeDiskGb, 50);
  await assert.rejects(machineShare(setup({ vm: { memory: 8 } }).ctx), /settings\.json: vm has no "memory"/);
});

test("AC2 pool: who waits follows a share that changes, and a broken file meanwhile changes nothing", async () => {
  const s = setup({ vm: {} }), first = await s.take("1", "large"), wait = s.take("2", "large");
  assert.equal(await state(wait), false);
  writeFileSync(join(s.home, ".config/factory/settings.json"), "{");
  assert.equal(await state(wait), false);
  settings(s.home, { vm: { cores: 20, memoryGb: 40 } });
  const second = await wait;
  assert.equal(second.cores, 8);
  const third = s.take("3", "large");
  assert.equal(await state(third), false);
  settings(s.home, { vm: { cores: 4, memoryGb: 8 } });
  // A look that has begun ends with what it has read.
  while ((await poolState(s.ctx)).waiting[0]?.cores !== 4) await new Promise((r) => { setTimeout(r, 2); });
  await first.release();
  assert.equal(await state(third), false, "the second has more than the share is now");
  await second.release();
  assert.deepEqual([(await third).cores, (await third).memoryGb], [4, 8]);
  await (await third).release();
});

test("AC5 pool: memory a new VM has not touched yet is not given a second time", async () => {
  const s = setup({ freeGb: () => 13 }), one = await s.take("1", "large"), wait = s.take("2", "medium");
  assert.equal(await state(wait), false, "13 GB are free, and 12 of them are the first one's");
  await editPool(s.ctx, (h) => { h.began -= 3 * 60_000; });
  await (await wait).release();
  await one.release();
});

test("AC6 pool: single tests one after the other do not hold up a merging job", async () => {
  const s = setup(), quick = (/** @type {string} */ job) => takeRoom(s.ctx, { size: "medium", orSmall: true, quick: true, owner: { project: "/p", job, task: null, rank: 2, since: 1 } });
  const held = [await quick("a"), await quick("b"), await quick("c")];
  assert.deepEqual(held.map((h) => h.size), ["medium", "medium", "medium"], "nobody else waits");
  const merging = s.take("m", "large", { rank: 1, since: 9 });
  assert.equal(await state(merging), false);
  const next = [quick("d"), quick("e")];
  await held[0].release();
  await held[1].release();
  await (await merging).release();
  for (const r of next) await (await r).release();
  await held[2].release();
});

/** A single test (`factory test`) that would like a medium VM and takes a small one. @param {ReturnType<typeof setup>} s @param {string} job */
const single = (s, job) => takeRoom(s.ctx, { size: "medium", orSmall: true, quick: true, owner: { project: "/p", job, task: null, rank: 2, since: 1 } });
/** Does it wait in line? @param {ReturnType<typeof setup>} s @param {string} job */
const inLine = async (s, job) => { for (let i = 0; i < 500 && !(await poolState(s.ctx)).waiting.some((w) => w.job === job); i++) await new Promise((r) => { setTimeout(r, 2); }); };

test("AC6 pool: a single test in the place kept for it takes nothing from the checks", async () => {
  const s = setup(), held = [await s.take("a", "large"), await s.take("b", "small"), await takeRoom(s.ctx, { size: "small", quick: true, owner: { project: "/p", job: "q", task: null, rank: 2, since: 1 } })];
  const merging = s.take("m", "medium", { rank: 1 });
  assert.equal(await state(merging), true, "8 + 2 + 4 are the 14 of the checks");
  for (const r of [...held, await merging]) await r.release();
});

test("AC6 pool: while that place is taken the next single test waits behind a merging job", async () => {
  const s = setup(), held = [await s.take("a", "large"), await s.take("b", "medium"), await s.take("c", "small")], first = single(s, "q1");
  assert.equal((await first).size, "small");
  const merging = s.take("m", "medium", { rank: 1 });
  await inLine(s, "m");
  const next = single(s, "q2");
  await inLine(s, "q2");
  await held[1].release();
  assert.equal(await state(merging), true);
  assert.equal(await state(next), false);
  await (await first).release();
  assert.equal((await next).size, "small", "now the place is free");
  for (const r of [held[0], held[2], await merging, await next]) await r.release();
});

test("AC6 pool: before others that wait a single test gets a small VM, also when a larger one would fit", async () => {
  const s = setup(), held = [await s.take("a", "large"), await s.take("b", "small")], waits = s.take("m", "large", { rank: 1 });
  await inLine(s, "m");
  const test = await single(s, "q");
  assert.equal(test.size, "small");
  await held[0].release();
  for (const r of [held[1], test, await waits]) await r.release();
});

test("AC6 pool: a share too small to keep a place lets single tests in after merging jobs and before the rest", async () => {
  const s = setup({ vm: { cores: 4, memoryGb: 8 } }), held = await s.take("a", "medium");
  /** @type {string[]} */
  const order = [];
  const wait = (/** @type {string} */ name, /** @type {Promise<any>} */ room) => room.then(async (r) => { order.push(name); await r.release(); });
  const all = [wait("check", s.take("c", "medium")), wait("test", single(s, "q")), wait("merging", s.take("m", "medium", { rank: 1 }))];
  for (const job of ["c", "q", "m"]) await inLine(s, job);
  await held.release();
  await Promise.all(all);
  assert.deepEqual(order, ["merging", "test", "check"]);
});
